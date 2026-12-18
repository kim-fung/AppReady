import childProcess from "node:child_process";
import { win32 } from "node:path";
import type { Frame } from "playwright";

const maxBytes = 16 * 1024;
const maxSteps = 12;
const maxName = 128;
const maxText = 512;
const admissionTimeout = 5_000;
const nativeTextbox = [
  "textarea", "input:not([type])",
  ...["text", "email", "tel", "url"].map((type) => `input[type="${type}" i]`),
].join(", ");

export type WorkflowStep =
  | { action: "fill"; name: string; value: string }
  | { action: "click"; name: string }
  | { action: "assertText"; text: string };

export interface WorkflowDeclaration {
  version: 1;
  steps: readonly WorkflowStep[];
}

type ReadinessFinding = {
  kind: "readiness";
  step: number;
} & (
  | { action: "fill" | "click"; role: "textbox" | "button";
      criterion: "exact-accessible-name" | "supported-native-textbox";
      reason: "missing-control" | "ambiguous-control"; observed: "zero" | "multiple";
      oneUnnamedButton?: true;
      remedy: "name-button" | "name-textbox" | "use-native-textbox" | "disambiguate-control" }
  | { action: "assertText"; criterion: "exact-visible-text";
      reason: "unavailable-confirmation"; observed: "zero" | "multiple";
      remedy: "show-confirmation" }
);

export type WorkflowObservation = { kind: "pass" } | ReadinessFinding;
export type WorkflowResult = WorkflowObservation
  | { kind: "config-error"; reason: "target" | "file" | "schema" }
  | { kind: "runner-error";
      reason: "interrupted" | "unavailable" | "scope" | "transport" | "action" | "deadline" | "cleanup"
        | "credentials" | "response";
      cleanupUnconfirmed?: true };

export class WorkflowAdmissionError extends Error {
  readonly reason: "file" | "schema";

  constructor(reason: "file" | "schema") {
    super(reason === "file" ? "Workflow file unavailable" : "Invalid workflow declaration");
    this.reason = reason;
  }
}

function invalidDeclaration(): never {
  throw new WorkflowAdmissionError("schema");
}

// JSON.parse owns grammar validation. Walk only structural tokens and string
// boundaries afterward, so escaped aliases are compared as decoded keys.
function rejectDuplicateKeys(source: string): void {
  const objects: (Set<string> | null)[] = [];
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gu)) {
    switch (token[0]) {
      case "{": objects.push(new Set()); break;
      case "[": objects.push(null); break;
      case "}":
      case "]": objects.pop(); break;
      default: {
        const keys = objects.at(-1);
        if (!keys) break;
        let next = token.index! + token[0].length;
        while (/\s/u.test(source.charAt(next))) next++;
        if (source.charAt(next) !== ":") break;
        const key: string = JSON.parse(token[0]);
        if (keys.has(key)) invalidDeclaration();
        keys.add(key);
      }
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasKeys(object: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

function boundedString(value: unknown, length: number, allowBlank = false): value is string {
  return typeof value === "string" && value.length <= length && (allowBlank || value.trim() !== "");
}

export function parseWorkflowDeclaration(source: string): WorkflowDeclaration {
  if (Buffer.byteLength(source, "utf8") > maxBytes) invalidDeclaration();
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return invalidDeclaration();
  }
  rejectDuplicateKeys(source);
  if (!record(raw) || !hasKeys(raw, "version", "steps") || raw.version !== 1 ||
      !Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > maxSteps) {
    return invalidDeclaration();
  }
  const steps = raw.steps.map((item: unknown): WorkflowStep => {
    if (!record(item) || !Object.hasOwn(item, "action")) return invalidDeclaration();
    const { action, name, value, text } = item;
    if (action === "fill" && hasKeys(item, "action", "name", "value") &&
        boundedString(name, maxName) && boundedString(value, maxText, true)) {
      return { action, name, value };
    }
    if (action === "click" && hasKeys(item, "action", "name") && boundedString(name, maxName)) {
      return { action, name };
    }
    if (action === "assertText" && hasKeys(item, "action", "text") && boundedString(text, maxText)) {
      return { action, text };
    }
    return invalidDeclaration();
  });
  if (steps.at(-1)?.action !== "assertText") return invalidDeclaration();
  return { version: 1, steps };
}

// Node's file APIs cannot open a path relative to a Windows directory handle
// without resolving reparse points. The fixed, no-profile OS helper opens
// from an OS-identified disk device and reads only from the verified handle.
// Both handles belong to the helper, including when a native open completes
// after Node has stopped waiting. No declaration data is interpolated as code.
const windowsRead = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public static class DeclarationFile {
  [StructLayout(LayoutKind.Sequential)] struct UnicodeString {
    public ushort Length, MaximumLength; public IntPtr Buffer;
  }
  [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes {
    public int Length; public IntPtr RootDirectory, ObjectName;
    public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoStatusBlock { public IntPtr Status, Information; }
  [StructLayout(LayoutKind.Sequential)] struct DeviceInformation { public uint Type, Characteristics; }
  [StructLayout(LayoutKind.Sequential)] struct FileInformation {
    public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
    public uint Serial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern uint GetDriveType(string root);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern uint QueryDosDevice(string name, StringBuilder target, int capacity);
  [DllImport("kernel32.dll")] static extern uint GetFileType(SafeFileHandle file);
  [DllImport("kernel32.dll")]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation information);
  [DllImport("ntdll.dll")]
  static extern int NtCreateFile(out SafeFileHandle file, uint access, ref ObjectAttributes attributes,
    out IoStatusBlock status, IntPtr size, uint fileAttributes, uint share, uint disposition,
    uint options, IntPtr ea, uint eaLength);
  [DllImport("ntdll.dll")]
  static extern int NtQueryVolumeInformationFile(SafeFileHandle file, out IoStatusBlock status,
    out DeviceInformation information, uint length, int informationClass);

  static SafeFileHandle Open(string name, IntPtr root, bool directory) {
    IntPtr chars = Marshal.StringToHGlobalUni(name);
    try {
      IntPtr str = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
      try {
        Marshal.StructureToPtr(new UnicodeString {
          Length = checked((ushort)(name.Length * 2)), MaximumLength = checked((ushort)(name.Length * 2 + 2)),
          Buffer = chars
        }, str, false);
        var attributes = new ObjectAttributes {
          Length = Marshal.SizeOf(typeof(ObjectAttributes)), RootDirectory = root, ObjectName = str,
          Attributes = 0x1040 // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
        };
        SafeFileHandle file;
        IoStatusBlock status;
        // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA (LIST_DIRECTORY for the root).
        // Deny shared delete on both, and shared writes on the declaration.
        // OPEN_REPARSE_POINT prevents following a final reparse even if the driver can open it.
        if (NtCreateFile(out file, 0x100081, ref attributes, out status, IntPtr.Zero, 0,
            directory ? 3u : 1u, 1, 0x200020u | (directory ? 1u : 0x40u), IntPtr.Zero, 0) != 0 ||
            file == null || file.IsInvalid) {
          if (file != null) file.Dispose();
          throw new IOException();
        }
        return file;
      } finally { Marshal.FreeHGlobal(str); }
    } finally { Marshal.FreeHGlobal(chars); }
  }

  static void Verify(SafeFileHandle file, bool directory) {
    FileInformation info;
    if (GetFileType(file) != 1 || !GetFileInformationByHandle(file, out info) ||
        (info.Attributes & 0x441400) != 0 || // reparse, offline or recall attributes
        ((info.Attributes & 0x10) != 0) != directory || (!directory && info.Links != 1))
      throw new IOException();
    IoStatusBlock status;
    DeviceInformation device;
    // FileFsDeviceInformation: require a disk device, not remote or virtual.
    if (NtQueryVolumeInformationFile(file, out status, out device, 8, 4) != 0 ||
        device.Type != 7 || (device.Characteristics & 0x50) != 0) throw new IOException();
  }

  public static string Read(string cwd, string relative) {
    // Snapshot the operating system's device mapping. Do not reopen via the
    // drive letter, which could be remapped between verification and open.
    var device = new StringBuilder(1024);
    if (QueryDosDevice(cwd.Substring(0, 2), device, device.Capacity) == 0 ||
        !Regex.IsMatch(device.ToString(), @"^\\Device\\HarddiskVolume[0-9]+\z"))
      throw new IOException();
    using (var root = Open(device.ToString() + cwd.Substring(2), IntPtr.Zero, true)) {
      Verify(root, true);
      using (var file = Open(relative, root.DangerousGetHandle(), false)) {
        Verify(file, false);
        using (var input = new FileStream(file, FileAccess.Read, 4096, false)) {
          byte[] bytes = new byte[${maxBytes + 1}];
          int used = 0;
          while (used < bytes.Length) {
            int count = input.Read(bytes, used, bytes.Length - used);
            if (count == 0) break;
            used += count;
          }
          if (used == bytes.Length) throw new IOException();
          return Convert.ToBase64String(bytes, 0, used);
        }
      }
    }
  }
}
'@
  $root = $env:APPREADY_DECLARATION_CWD
  $driveType = [DeclarationFile]::GetDriveType($root.Substring(0, 3))
  if ($driveType -ne 3) { exit (10 + $driveType) }
  [Console]::Write([DeclarationFile]::Read($root, $env:APPREADY_DECLARATION_RELATIVE))
} catch { exit 1 }
`;

function localDeclarationPath(path: string): { cwd: string; relative: string } {
  const cwd = process.cwd();
  // Only accept a relative spelling. In particular, win32.relative can
  // fold case in an absolute prefix and open a different file under cwd.
  if (process.platform !== "win32" || !/^[A-Za-z]:\\/u.test(cwd) || !path || path.length > 4_096 ||
      win32.isAbsolute(path)) throw new WorkflowAdmissionError("file");
  const names = path.replace(/^\.[\\/]/u, "").split(/[\\/]/u);
  if (names.some((name) => !name || /[ .]$/u.test(name) || /[:*?"<>|\u0000-\u001f]/u.test(name))) {
    throw new WorkflowAdmissionError("file");
  }
  const relative = names.join("\\");
  if (cwd.length + relative.length > 4_096) throw new WorkflowAdmissionError("file");
  return { cwd, relative };
}

function windowsSystemDirectory(): string {
  // Node's diagnostic report enumerates modules already mapped by the OS
  // loader. Anchor to the agreeing startup DLLs in the protected installation
  // directory, not an inherited SystemRoot, PATH, or executable search.
  const { sharedObjects } = process.report.getReport();
  if (!Array.isArray(sharedObjects) || sharedObjects.some((path) => typeof path !== "string")) {
    throw new WorkflowAdmissionError("file");
  }
  function loadedDirectory(dll: string): string {
    const matches = sharedObjects.filter((path) => win32.basename(path).toLowerCase() === dll);
    if (matches.length !== 1) throw new WorkflowAdmissionError("file");
    const directory = win32.dirname(matches[0]);
    if (!/^[a-z]:\\(?:[^\\/:*?"<>|\u0000-\u001f]+\\)+(?:system32|syswow64)$/iu.test(directory) ||
        win32.normalize(directory) !== directory) throw new WorkflowAdmissionError("file");
    return directory;
  }
  const system = loadedDirectory("kernel32.dll");
  if (system.toLowerCase() !== loadedDirectory("ntdll.dll").toLowerCase()) {
    throw new WorkflowAdmissionError("file");
  }
  return system;
}

function readLocalBytes(path: string, signal: AbortSignal, end: number): Promise<Buffer> {
  const { cwd, relative } = localDeclarationPath(path);
  const system = windowsSystemDirectory();
  const systemRoot = win32.dirname(system);
  const powerShellDirectory = win32.join(system, "WindowsPowerShell", "v1.0");
  const executable = win32.join(powerShellDirectory, "powershell.exe");
  signal.throwIfAborted();
  if (performance.now() >= end) throw new WorkflowAdmissionError("file");
  const script = Buffer.from(windowsRead, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", script], {
      cwd: system, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      env: {
        SystemRoot: systemRoot, windir: systemRoot, PATH: system,
        PSModulePath: win32.join(powerShellDirectory, "Modules"),
        TEMP: process.env.TEMP, TMP: process.env.TMP,
        APPREADY_DECLARATION_CWD: cwd, APPREADY_DECLARATION_RELATIVE: relative,
      },
    });
    const stdout = child.stdout!;
    let waiting = true;
    let output = "";
    function finish(): boolean {
      if (!waiting) return false;
      waiting = false;
      signal.removeEventListener("abort", stop);
      return true;
    }
    function stop(): void {
      if (!finish()) return;
      // Do not wait again on a stalled native operation or its pipes.
      try { child.kill(); } catch { /* The owner may have already exited. */ }
      stdout.destroy();
      child.unref();
      reject(new WorkflowAdmissionError("file"));
    }
    child.on("error", stop);
    stdout.on("error", stop);
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (!waiting) return;
      output += chunk;
      if (output.length > Math.ceil(maxBytes / 3) * 4) stop();
    });
    child.once("close", (code) => {
      if (!waiting) return;
      if (signal.aborted || performance.now() >= end || code !== 0) return stop();
      const bytes = Buffer.from(output, "base64");
      if (bytes.length > maxBytes || bytes.toString("base64") !== output) return stop();
      if (finish()) resolve(bytes);
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

export async function readWorkflowDeclaration(
  path: string, { signal }: { signal?: AbortSignal } = {},
): Promise<WorkflowDeclaration> {
  let source: string;
  try {
    signal?.throwIfAborted();
    const end = performance.now() + admissionTimeout;
    const time = AbortSignal.timeout(admissionTimeout);
    const active = signal ? AbortSignal.any([signal, time]) : time;
    const bytes = await readLocalBytes(path, active, end);
    active.throwIfAborted();
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    signal?.throwIfAborted();
    throw new WorkflowAdmissionError("file");
  }
  signal?.throwIfAborted();
  return parseWorkflowDeclaration(source);
}

interface ReplayWork {
  signal: AbortSignal;
  timeout(): number;
  run<T>(start: () => Promise<T>, disposeLate?: (value: T) => Promise<void>): Promise<T>;
  oneUnnamedButton(): Promise<true | undefined>;
  observeConfirmation(text: string): Promise<"confirmed" | "zero" | "multiple">;
}

// Fixed read-only code serialized to the runner's isolated world. Only
// literal text and the runner's observation cutoff are passed as values.
export async function observeRenderedText({ text, cutoff }: {
  text: string; cutoff: number;
}): Promise<"confirmed" | "zero" | "multiple"> {
  function sample(): "confirmed" | "zero" | "multiple" {
    const root = document.body;
    if (!root) return "zero";
    const scan = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const elements: HTMLElement[] = [];
    let nodes = 0;
    let codeUnits = 0;
    for (let node: Node | null = root; node; node = scan.nextNode()) {
      if (++nodes > 4_096) throw new Error("Confirmation observation limit exceeded");
      if (node instanceof Text) codeUnits += node.length;
      if (codeUnits > 128 * 1024) throw new Error("Confirmation observation limit exceeded");
      if (node instanceof HTMLElement) elements.push(node);
    }
    // Walk descendants before ancestors. An ancestor containing a literal
    // visible match is not a second confirmation of that same text.
    let found: HTMLElement | undefined;
    for (let index = elements.length - 1; index >= 0; index--) {
      const element = elements[index];
      if (found && element.contains(found)) continue;
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      const { width, height } = element.getBoundingClientRect();
      if (!(width > 0 && height > 0) || element.innerText !== text) continue;
      if (found) return "multiple";
      found = element;
    }
    return found ? "confirmed" : "zero";
  }
  // Sample in the renderer so the final reads need no fresh round trip.
  // Convert the supplied, same-host performance timestamp to the renderer
  // timeline: a delayed initial dispatch must not restart the window.
  const end = Math.min(cutoff - performance.timeOrigin, performance.now() + 1_500);
  let observed: "zero" | "multiple" = "zero";
  let lastSample = -Infinity;
  for (;;) {
    const before = end - performance.now();
    if (before <= 0) break;
    if (before <= 4) {
      // Do not start a new layout read with only a timer tick left.
      await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(before)));
      continue;
    }
    const bucket = sample();
    const completed = performance.now();
    // A read that was in flight at expiry is a failed observation, even
    // when the previous successful read was recent. Timer jitter alone is
    // handled separately by the freshness check after the loop.
    if (completed >= end) throw new Error("Confirmation read exceeded its window");
    if (bucket === "confirmed") return bucket;
    observed = bucket;
    lastSample = completed;
    const remaining = end - completed;
    if (remaining > 0) {
      // Take multiple samples in the tail rather than relying on one
      // just-before-expiry timer that scheduling jitter could skip entirely.
      const interval = remaining > 100 ? Math.min(50, remaining - 100) : 4;
      await new Promise<void>((resolve) => setTimeout(resolve, interval));
    }
  }
  // A stalled renderer that skips the final sampling interval has not
  // completed a healthy observation. Do not return an old bucket.
  if (end - lastSample > 20) throw new Error("Confirmation sampling was interrupted");
  return observed;
}

export async function executeWorkflowSteps(
  frame: Frame, declaration: WorkflowDeclaration, work: ReplayWork,
): Promise<WorkflowObservation> {
  const actionOptions = () => ({ signal: work.signal, timeout: work.timeout() });
  for (const [index, instruction] of declaration.steps.entries()) {
    const step = index + 1;
    const { action } = instruction;
    if (action === "assertText") {
      const observed = await work.observeConfirmation(instruction.text);
      if (observed === "confirmed") continue;
      return {
        kind: "readiness", step, action, criterion: "exact-visible-text",
        reason: "unavailable-confirmation", observed, remedy: "show-confirmation",
      };
    }

    const role = action === "fill" ? "textbox" : "button";
    const semantic = frame.getByRole(role, { name: instruction.name, exact: true });
    async function semanticFinding(observed: "zero" | "multiple"): Promise<ReadinessFinding> {
      const oneUnnamedButton = observed === "zero" && action === "click" ? await work.oneUnnamedButton() : undefined;
      return {
        kind: "readiness", step, action, role, criterion: "exact-accessible-name",
        reason: observed === "zero" ? "missing-control" : "ambiguous-control", observed,
        remedy: observed === "multiple" ? "disambiguate-control" : action === "fill" ? "name-textbox" : "name-button",
        ...(oneUnnamedButton ? { oneUnnamedButton } : {}),
      };
    }
    function unsupportedTextbox(): ReadinessFinding {
      return {
        kind: "readiness", step, action, role, criterion: "supported-native-textbox",
        reason: "missing-control", observed: "zero", remedy: "use-native-textbox",
      };
    }
    const dispose = async (handles: Awaited<ReturnType<typeof semantic.elementHandles>>) => {
      await Promise.allSettled(handles.map((handle) => handle.dispose()));
    };
    const matches = await work.run(() => semantic.elementHandles(), dispose);
    try {
      if (matches.length !== 1) return await semanticFinding(matches.length === 0 ? "zero" : "multiple");
      const [bound] = matches;
      const native = action === "fill" ? nativeTextbox : "";
      if (native && !await work.run(() => bound.evaluate((node, selector) => node.matches(selector), native))) {
        return unsupportedTextbox();
      }
      if (native && !await work.run(() => bound.isEditable())) throw new Error("Workflow action unavailable");
      // Move the normal actionability wait before the last semantic check
      // when possible. A real click still has its own Playwright checks.
      if (action === "click") await work.run(() => bound.click({ ...actionOptions(), trial: true }));
      const dispatch = await work.run(() => semantic.evaluateAll((current, { bound, native, value }) => {
        if (current.length === 0) return "zero";
        if (current.length !== 1) return "multiple";
        if (current[0] !== bound || !bound.isConnected) return "changed";
        if (!native) return "click";
        const node = bound instanceof HTMLTextAreaElement ? HTMLTextAreaElement
          : bound instanceof HTMLInputElement ? HTMLInputElement : undefined;
        if (!node || !bound.matches(native)) return "unsupported";
        const { width, height } = bound.getBoundingClientRect();
        if (bound.matches(':disabled, [readonly], [aria-readonly="true" i]') ||
            !bound.checkVisibility({ visibilityProperty: true }) || !(width > 0 && height > 0)) return "changed";
        for (let ancestor: Element | null = bound; ancestor;) {
          if (ancestor.matches('[inert], [aria-disabled="true" i]')) return "changed";
          const root = ancestor.getRootNode();
          ancestor = ancestor.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
        }
        const setValue = Object.getOwnPropertyDescriptor(node.prototype, "value")?.set;
        if (!setValue || typeof value !== "string") return "changed";
        // No focus, selection, page keyboard, or second action call. Native
        // value assignment and both notifications target the checked node.
        setValue.call(bound, value);
        bound.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        bound.dispatchEvent(new Event("change", { bubbles: true }));
        return "filled";
      }, { bound, native, value: action === "fill" ? instruction.value : undefined }));
      if (dispatch === "zero" || dispatch === "multiple") return await semanticFinding(dispatch);
      if (dispatch === "unsupported") return unsupportedTextbox();
      if (action === "fill" && dispatch === "filled") continue;
      if (action !== "click" || dispatch !== "click") throw new Error("Workflow action unavailable");
      // A real click cannot be issued inside the selector callback with
      // public Playwright APIs. Keep the handle and do not force or retarget.
      await work.run(() => bound.click(actionOptions()));
    } finally {
      void dispose(matches);
    }
  }
  return { kind: "pass" };
}
