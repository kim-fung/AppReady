import { startFixtureServer } from "../fixtures/server.ts";
import { capturePage, closeWithin, withinDeadline } from "./capture.ts";
import type { Observation } from "./evidence.ts";

type Side = "clear" | "impaired";
type Diagnostic = "interrupted" | `${Side} button ${"missing" | "ambiguous"}` | `${Side} observation unavailable`;

export class ComparisonError extends Error {
  readonly diagnostic: Diagnostic;

  constructor(diagnostic: Diagnostic, options?: ErrorOptions) {
    super(diagnostic, options);
    this.diagnostic = diagnostic;
  }
}

export type ComparisonKind = "create-name-missing" | "equal" | "different";

export interface ComparisonSide {
  role: "button";
  name: string;
}

export interface Comparison {
  kind: ComparisonKind;
  clear: ComparisonSide;
  impaired: ComparisonSide;
}

export interface CompareOptions {
  signal?: AbortSignal;
  observe?: typeof capturePage;
  openFixtures?: typeof startFixtureServer;
}

function requireButton(observation: Observation, side: Side): ComparisonSide {
  const buttons = observation.nodes.filter(({ role }) => role === "button");
  if (!buttons.length) throw new ComparisonError(`${side} button missing`);
  if (buttons.length !== 1) throw new ComparisonError(`${side} button ambiguous`);
  return { role: "button", name: buttons[0].name };
}

function checkInterrupted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ComparisonError("interrupted");
}

export function compareObservations(clearObservation: Observation, impairedObservation: Observation): Comparison {
  const clear = requireButton(clearObservation, "clear");
  const impaired = requireButton(impairedObservation, "impaired");
  let kind: ComparisonKind = "different";
  if (clear.name === impaired.name) kind = "equal";
  else if (clear.name === "Create" && impaired.name === "") kind = "create-name-missing";
  return { kind, clear, impaired };
}

export async function compareFixtures(options: CompareOptions = {}): Promise<Comparison> {
  const { signal, observe = capturePage, openFixtures = startFixtureServer } = options;
  checkInterrupted(signal);
  let fixtures;
  try {
    fixtures = await withinDeadline(openFixtures, performance.now() + 5_000, signal, (late) => late.close());
  } catch (error) {
    checkInterrupted(signal);
    throw error;
  }
  let comparison: Comparison;
  try {
    const read = async (side: Side): Promise<Observation> => {
      checkInterrupted(signal);
      try {
        return await observe(new URL(`/${side}`, fixtures.origin), { signal });
      } catch (error) {
        checkInterrupted(signal);
        throw new ComparisonError(`${side} observation unavailable`, { cause: error });
      }
    };
    const clear = await read("clear");
    const impaired = await read("impaired");
    checkInterrupted(signal);
    comparison = compareObservations(clear, impaired);
  } finally {
    const closed = await closeWithin(() => fixtures.close(), performance.now() + 3_000);
    if (!closed) {
      checkInterrupted(signal);
      throw new Error("Fixture shutdown unavailable");
    }
  }
  checkInterrupted(signal);
  return comparison;
}
