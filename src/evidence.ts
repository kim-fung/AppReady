export const SCOPE_NOTE = "Scope: main document only; embedded frames not inspected.";

export interface ControlStates {
  disabled?: boolean;
  checked?: boolean | "mixed";
  expanded?: boolean;
  pressed?: boolean | "mixed";
  selected?: boolean;
  required?: boolean;
}

export interface EvidenceNode {
  role: string;
  name: string;
  states: ControlStates;
}

export interface Observation {
  nodes: EvidenceNode[];
}

const roles = new Set([
  "button", "textbox", "searchbox", "checkbox", "radio", "switch", "combobox", "listbox", "option",
  "slider", "spinbutton", "link", "heading", "main", "navigation", "form", "list", "listitem",
]);
const stateNames = ["disabled", "checked", "expanded", "pressed", "selected", "required"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readName(node: Record<string, unknown>): string {
  if (node.name === undefined) return "";
  if (!isRecord(node.name) || typeof node.name.value !== "string") {
    throw new Error("Invalid Chromium accessible name");
  }
  return node.name.value;
}

function readStates(node: Record<string, unknown>): ControlStates {
  if (node.properties === undefined) return {};
  if (!Array.isArray(node.properties)) throw new Error("Invalid Chromium accessibility properties");
  const found = new Map<string, boolean | "mixed">();
  for (const property of node.properties) {
    if (!isRecord(property) || typeof property.name !== "string") {
      throw new Error("Invalid Chromium accessibility property");
    }
    const key = stateNames.find((name) => name === property.name);
    if (!key) continue;
    if (!isRecord(property.value) || found.has(key)) throw new Error("Invalid Chromium control state");
    const { type, value } = property.value;
    if ((type === "boolean" || type === "booleanOrUndefined") && typeof value === "boolean") {
      found.set(key, value);
    } else if (type === "tristate" && (key === "checked" || key === "pressed")) {
      if (value === "true" || value === "false") found.set(key, value === "true");
      else if (value === "mixed") found.set(key, "mixed");
      else if (value !== undefined) throw new Error("Invalid Chromium tristate");
    } else if (type !== "booleanOrUndefined" || value !== undefined) {
      throw new Error("Invalid Chromium control state");
    }
  }
  return Object.fromEntries(stateNames.flatMap((name) => found.has(name) ? [[name, found.get(name)]] : []));
}

export function projectRootAX(response: unknown): Observation {
  if (!isRecord(response) || !Array.isArray(response.nodes)) {
    throw new Error("Chromium accessibility observation unavailable");
  }
  const byId = new Map<string, Record<string, unknown>>();
  let root: Record<string, unknown> | undefined;
  for (const node of response.nodes) {
    if (!isRecord(node) || typeof node.nodeId !== "string" || typeof node.ignored !== "boolean" ||
        byId.has(node.nodeId) || (node.childIds !== undefined &&
          (!Array.isArray(node.childIds) || node.childIds.some((id) => typeof id !== "string")))) {
      throw new Error("Invalid Chromium accessibility node");
    }
    byId.set(node.nodeId, node);
    if (!node.ignored && isRecord(node.role) && node.role.value === "RootWebArea" && node.parentId === undefined) {
      if (root) throw new Error("Ambiguous Chromium document root");
      root = node;
    }
  }
  if (!root) throw new Error("Chromium document root unavailable");

  const nodes: EvidenceNode[] = [];
  const visited = new Set<Record<string, unknown>>();
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (visited.has(node)) throw new Error("Invalid Chromium accessibility tree");
    visited.add(node);
    // A linked document root is an explicit frame boundary, not a subtree to
    // validate or read here. An unresolved ID, even under an iframe element,
    // does not identify such a boundary.
    if (node !== root && isRecord(node.role) && node.role.value === "RootWebArea") continue;
    if (!node.ignored) {
      if (!isRecord(node.role) || typeof node.role.value !== "string") {
        throw new Error("Invalid Chromium accessibility role");
      }
      const { value: role } = node.role;
      if (roles.has(role)) nodes.push({ role, name: readName(node), states: readStates(node) });
    }
    if (Array.isArray(node.childIds)) {
      for (let index = node.childIds.length - 1; index >= 0; index--) {
        const child = byId.get(node.childIds[index]);
        if (!child) throw new Error("Incomplete Chromium accessibility tree");
        pending.push(child);
      }
    }
  }
  return { nodes };
}

export function quoteName(name: string): string {
  return JSON.stringify(name).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
