import { capturePage, runWorkflow } from "./capture.ts";
import { compareFixtures, ComparisonError } from "./compare.ts";
import type { Comparison, ComparisonSide } from "./compare.ts";
import { quoteName, SCOPE_NOTE } from "./evidence.ts";
import type { Observation } from "./evidence.ts";
import { readWorkflowDeclaration, WorkflowAdmissionError } from "./workflow.ts";
import type { WorkflowResult } from "./workflow.ts";

export function parseInspectUrl(input: unknown): URL {
  if (typeof input !== "string" || input.trim() !== input || /[\u0000-\u001f\u007f]/u.test(input)) {
    throw new Error("Expected an explicit HTTP(S) URL");
  }
  // WHATWG parsing repairs extra slashes and treats backslashes like slashes
  // before the query/fragment. Require the raw document target to be explicit.
  const authority = /^https?:\/\/([^/?#\\]+)(?=[/?#]|$)/i.exec(input)?.[1];
  if (!authority || input.split(/[?#]/u, 1)[0].includes("\\")) {
    throw new Error("Expected an explicit HTTP(S) URL");
  }
  const target = new URL(input);
  if ((target.protocol !== "http:" && target.protocol !== "https:") || !target.hostname) {
    throw new Error("Expected an explicit HTTP(S) URL");
  }
  if (authority.includes("@") || target.username || target.password) throw new Error("URL credentials are not allowed");
  return target;
}

export function renderInspect(observation: Observation): string {
  if (!observation.nodes.length) return `No selected main-document semantics observed\n${SCOPE_NOTE}\n`;
  const lines = observation.nodes.map(({ role, name, states }) => {
    const named = name === "" ? "no accessible name" : `name=${quoteName(name)}`;
    const properties = Object.entries(states).map(([key, value]) => ` ${key}=${value}`).join("");
    return `${role} ${named}${properties}`;
  });
  return ["Observed main-document semantics", ...lines, SCOPE_NOTE, ""].join("\n");
}

export function renderCompare(comparison: Comparison): string {
  const lead = {
    "create-name-missing": "Difference: the Create button has no accessible name in impaired.",
    equal: "No Create name contrast observed.",
    different: "Difference: observed button names differ outside the expected Create contrast.",
  }[comparison.kind];
  const format = ({ role, name }: ComparisonSide) =>
    `${role} ${name === "" ? "no accessible name" : `name=${quoteName(name)}`}`;
  return [
    lead, `Clear: ${format(comparison.clear)}`, `Impaired: ${format(comparison.impaired)}`,
    SCOPE_NOTE, "Workflow not run.", "",
  ].join("\n");
}

function renderWorkflowResult(result: WorkflowResult): string {
  switch (result.kind) {
    case "pass":
      return "Workflow passed: exact visible confirmation observed for this declaration and environment.\n";
    case "config-error":
      return `workflow: configuration error; ${{
        target: "supply one authorized HTTP(S) URL and one relative local declaration path.",
        file: "use a relative path to a readable UTF-8 file of at most 16 KiB beneath the current directory on a verified Windows local drive.",
        schema: "correct the version-1 declaration and step schema.",
      }[result.reason]}\n`;
    case "runner-error":
      return `workflow: runner error; ${{
        interrupted: "interrupted.",
        scope: "page or intercepted request left the declared scope.",
        transport: "browser or transport unavailable.",
        action: "action or observation unavailable.",
        credentials: "browser credential policy could not be preserved.",
        response: "buffered replay response unavailable or unsupported.",
        deadline: "work deadline exceeded.",
        cleanup: "browser cleanup could not be confirmed.",
        unavailable: "browser operation, scope, or cleanup unavailable.",
      }[result.reason]}${result.cleanupUnconfirmed ? " Browser cleanup could not be confirmed." : ""}\n`;
    case "readiness": {
      const remedy = {
        "name-button": "Expose the visible label to accessibility APIs as the button's accessible name. Remove hiding from the label text or supply an equivalent name.",
        "name-textbox": "Give the textbox the exact accessible name required by the declaration.",
        "use-native-textbox": "Supply a supported native textbox with the exact accessible name.",
        "disambiguate-control": "Give the intended control a distinct accessible name and declare that name.",
        "show-confirmation": "Show one visible confirmation with the exact declared text after completion.",
      }[result.remedy];
      const observed = {
        zero: "zero exact matches", multiple: "multiple exact matches",
      }[result.observed];
      if (result.action === "assertText") {
        return `Workflow finding: step ${result.step} (assertText): exact visible confirmation unavailable; ${observed}. ${remedy}\n`;
      }
      const criterion = result.criterion === "supported-native-textbox"
        ? "supported native textbox with exact accessible name" : "exact accessible name";
      const reason = result.reason === "missing-control" ? "missing control" : "ambiguous control";
      const advisory = result.oneUnnamedButton ? " Independently observed one unnamed main-document button." : "";
      return `Workflow finding: step ${result.step} (${result.action}): ${result.role}, ${criterion}; ${observed} (${reason}).${advisory} ${remedy}\n`;
    }
  }
}

type WorkflowFinding = Extract<WorkflowResult, { kind: "readiness" }>;
type ControlFinding = Exclude<WorkflowFinding, { action: "assertText" }>;
type WorkflowConfigReason = Extract<WorkflowResult, { kind: "config-error" }>["reason"];
type WorkflowRunnerReason = Extract<WorkflowResult, { kind: "runner-error" }>["reason"];

type WorkflowReportV1 = {
  schemaVersion: 1;
  outcome:
    | { kind: "pass"; evidence: { criterion: "exact-visible-text" } }
    | { kind: "config-error"; reason: WorkflowConfigReason }
    | { kind: "runner-error"; reason: WorkflowRunnerReason; cleanupUnconfirmed?: true }
    | { kind: "readiness"; reason: "unavailable-confirmation"; remedy: "show-confirmation";
        evidence: { step: number; action: "assertText"; criterion: "exact-visible-text"; observed: "zero" | "multiple" } }
    | { kind: "readiness"; reason: ControlFinding["reason"]; remedy: ControlFinding["remedy"];
        evidence: { step: number; action: ControlFinding["action"]; role: ControlFinding["role"];
          criterion: ControlFinding["criterion"]; observed: ControlFinding["observed"]; oneUnnamedButton?: true } };
};

function workflowOutcome(result: WorkflowResult): WorkflowReportV1["outcome"] {
  switch (result.kind) {
    case "pass":
      return { kind: "pass", evidence: { criterion: "exact-visible-text" } };
    case "config-error":
      return { kind: "config-error", reason: result.reason };
    case "runner-error": {
      const outcome: Extract<WorkflowReportV1["outcome"], { kind: "runner-error" }> = {
        kind: "runner-error", reason: result.reason,
      };
      if (result.cleanupUnconfirmed === true) outcome.cleanupUnconfirmed = true;
      return outcome;
    }
    case "readiness": {
      if (result.action === "assertText") {
        return {
          kind: "readiness", reason: result.reason, remedy: result.remedy,
          evidence: { step: result.step, action: result.action, criterion: result.criterion, observed: result.observed },
        };
      }
      const evidence: Extract<WorkflowReportV1["outcome"], { reason: ControlFinding["reason"] }>["evidence"] = {
        step: result.step, action: result.action, role: result.role, criterion: result.criterion, observed: result.observed,
      };
      if (result.action === "click" && result.observed === "zero" && result.oneUnnamedButton === true) {
        evidence.oneUnnamedButton = true;
      }
      return { kind: "readiness", reason: result.reason, remedy: result.remedy, evidence };
    }
  }
}

function workflowExitCode(result: WorkflowResult): 0 | 1 | 2 {
  switch (result.kind) {
    case "pass": return 0;
    case "readiness": return 1;
    case "config-error":
    case "runner-error": return 2;
  }
}

function isWorkflowJson(args: readonly string[]): boolean {
  return args[0] === "workflow" && args[1] === "--json";
}

function writeWorkflowJson(result: WorkflowResult, stdout: (text: string) => void): void {
  const report: WorkflowReportV1 = { schemaVersion: 1, outcome: workflowOutcome(result) };
  stdout(`${JSON.stringify(report)}\n`);
}

async function workflowCommand(args: string[], signal?: AbortSignal): Promise<WorkflowResult> {
  if (signal?.aborted) return { kind: "runner-error", reason: "interrupted" };
  let target: URL;
  try {
    if (args.length !== 3) return { kind: "config-error", reason: "target" };
    target = parseInspectUrl(args[1]);
  } catch {
    return { kind: "config-error", reason: "target" };
  }
  try {
    const declaration = await readWorkflowDeclaration(args[2], { signal });
    signal?.throwIfAborted();
    return await runWorkflow(target, declaration, { signal });
  } catch (error) {
    if (signal?.aborted) return { kind: "runner-error", reason: "interrupted" };
    if (error instanceof WorkflowAdmissionError) return { kind: "config-error", reason: error.reason };
    return { kind: "runner-error", reason: "unavailable" };
  }
}

interface CliOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
  compare?: typeof compareFixtures;
}

export async function runCli(args: string[], options: CliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? ((text) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text) => process.stderr.write(text));
  if (args[0] === "workflow") {
    const machine = isWorkflowJson(args);
    const candidate = await workflowCommand(machine ? [args[0], ...args.slice(2)] : args, options.signal);
    const result = options.signal?.aborted && candidate.kind !== "runner-error"
      ? { kind: "runner-error", reason: "interrupted" } as const : candidate;
    if (machine) writeWorkflowJson(result, stdout);
    else if (result.kind === "config-error" || result.kind === "runner-error") stderr(renderWorkflowResult(result));
    else stdout(renderWorkflowResult(result));
    return workflowExitCode(result);
  }
  if (args[0] === "compare") {
    if (args.length !== 1) {
      stderr("compare: invalid arguments\n");
      return 1;
    }
    let rendered: string;
    try {
      rendered = renderCompare(await (options.compare ?? compareFixtures)({ signal: options.signal }));
      if (options.signal?.aborted) throw new ComparisonError("interrupted");
    } catch (error) {
      const diagnostic = options.signal?.aborted ? "interrupted" :
        error instanceof ComparisonError ? error.diagnostic : "observation unavailable";
      stderr(`compare: ${diagnostic}\n`);
      return 1;
    }
    stdout(rendered);
    return 0;
  }
  let target: URL;
  try {
    if (args.length !== 2 || args[0] !== "inspect") throw new Error("Invalid inspect arguments");
    target = parseInspectUrl(args[1]);
  } catch {
    stderr("inspect: invalid target\n");
    return 1;
  }
  let rendered: string;
  try {
    rendered = renderInspect(await capturePage(target, { signal: options.signal }));
  } catch {
    stderr("inspect: observation unavailable\n");
    return 1;
  }
  stdout(rendered);
  return 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  function refuseStartup(diagnostic: string): number {
    if (args[0] !== "workflow") {
      process.stderr.write(diagnostic);
      return 1;
    }
    const result = { kind: "runner-error", reason: "unavailable" } as const;
    if (isWorkflowJson(args)) writeWorkflowJson(result, (text) => process.stdout.write(text));
    else process.stderr.write(diagnostic);
    return workflowExitCode(result);
  }

  // Playwright can configure raw logging while it is being imported. Keep the
  // static import graph Playwright-free; even invalid commands must pass here first.
  const diagnostics = ["DEBUG", "DEBUG_FILE", "NODE_DEBUG", ...["PWDEBUG", "PWDEBUGIMPL"].flatMap((key) => [
    key, `npm_config_${key.toLowerCase()}`, `npm_package_config_${key.toLowerCase()}`,
  ])];
  if (diagnostics.some((key) => process.env[key])) {
    return refuseStartup("appready: inherited diagnostics are not supported\n");
  }
  if (process.env.SELENIUM_REMOTE_URL) {
    return refuseStartup("appready: remote Chromium is not supported\n");
  }
  if (isWorkflowJson(args)) {
    // Match pinned Playwright: the first defined value wins, even if empty.
    const skipHostValidation = process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS ??
      process.env.npm_config_playwright_skip_validate_host_requirements ??
      process.env.npm_package_config_playwright_skip_validate_host_requirements;
    if (skipHostValidation && skipHostValidation !== "false" && skipHostValidation !== "0") {
      return refuseStartup("appready: skipping Chromium host requirements validation is not supported\n");
    }
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await runCli(args, { signal: controller.signal });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) process.exitCode = await main();
