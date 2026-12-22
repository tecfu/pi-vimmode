import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export type ExternalEditorCursor = {
  line: number;
  col: number;
};

export type ExternalEditorResult =
  | { status: "complete"; content: string; cursor?: ExternalEditorCursor }
  | { status: "failed"; message: string };

export type EditInExternalEditorOptions = {
  command: string;
  content: string;
  cursor?: ExternalEditorCursor;
  cwd?: string;
  platform?: NodeJS.Platform;
};

export type ResolveExternalEditorOptions = {
  cwd?: string;
  projectTrusted?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSettingsFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function loadExternalEditorSettings(cwd: string, projectTrusted: boolean): Record<string, unknown> {
  const globalSettings = readSettingsFile(join(getAgentDir(), "settings.json")) ?? {};
  if (!projectTrusted) return globalSettings;
  const projectSettings = readSettingsFile(join(cwd, CONFIG_DIR_NAME, "settings.json")) ?? {};
  return { ...globalSettings, ...projectSettings };
}

export function resolveExternalEditorCommand(
  settings?: unknown,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = isRecord(settings) ? settings.externalEditor : undefined;
  if (typeof configured === "string" && configured.trim() !== "") return configured;
  const environmentEditor = env.VISUAL || env.EDITOR;
  if (environmentEditor) return environmentEditor;
  return platform === "win32" ? "notepad" : "nano";
}

export function loadExternalEditorCommand(options: ResolveExternalEditorOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const settings = loadExternalEditorSettings(cwd, options.projectTrusted ?? false);
  return resolveExternalEditorCommand(settings, options.env, options.platform);
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens;
}

const EXTERNAL_EDITOR_CURSOR_ENV = "PI_VIMMODE_CURSOR_FILE";

function isVimFamily(executable: string): boolean {
  const name = basename(executable)
    .toLowerCase()
    .replace(/\.exe$/, "");
  return new Set(["nvim", "vim", "vi", "gvim", "mvim", "ex"]).has(name);
}

function isVimFamilyCommand(command: string): boolean {
  const executable = tokenizeCommand(command)[0];
  return executable !== undefined && isVimFamily(executable);
}

function cursorPosition(
  content: string,
  cursor: ExternalEditorCursor,
): { line: number; col: number } {
  const lines = content.split("\n");
  const line = Math.max(0, Math.min(cursor.line, lines.length - 1));
  const sourceLine = lines[line] ?? "";
  const column = Math.max(0, Math.min(cursor.col, sourceLine.length));
  return {
    line: line + 1,
    col: Buffer.byteLength(sourceLine.slice(0, column), "utf8") + 1,
  };
}

export function externalEditorCursorArgs(
  command: string,
  content: string,
  cursor: ExternalEditorCursor | undefined,
): string[] {
  if (!cursor || !isVimFamilyCommand(command)) return [];
  const position = cursorPosition(content, cursor);
  return [`+call cursor(${position.line},${position.col})`];
}

export function externalEditorExitCursorArgs(command: string): string[] {
  if (!isVimFamilyCommand(command)) return [];
  return [
    `+autocmd VimLeavePre * call writefile([line('.') . ':' . col('.') . ':' . mode(1)], $${EXTERNAL_EDITOR_CURSOR_ENV})`,
  ];
}

function byteOffsetToCodeUnit(line: string, byteOffset: number): number {
  const bytes = Buffer.from(line, "utf8");
  let target = Math.max(0, Math.min(byteOffset, bytes.length));
  if (target >= bytes.length) return line.length;
  while (target > 0) {
    const byte = bytes[target];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    target--;
  }
  return bytes.subarray(0, target).toString("utf8").length;
}

function readExternalEditorCursor(path: string, content: string): ExternalEditorCursor | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const raw = readFileSync(path, "utf8").trim();
    const match = /^(\d+):(\d+):(.*)$/s.exec(raw);
    if (!match) return undefined;
    const lineNumber = Number(match[1]);
    const byteColumn = Number(match[2]);
    if (
      !Number.isInteger(lineNumber) ||
      !Number.isInteger(byteColumn) ||
      lineNumber < 1 ||
      byteColumn < 1
    )
      return undefined;
    const lines = content.split("\n");
    const line = Math.min(lineNumber - 1, lines.length - 1);
    const lineText = lines[line] ?? "";
    const byteOffset = (match[3] ?? "").startsWith("i") ? byteColumn : byteColumn - 1;
    const col = byteOffsetToCodeUnit(lineText, Math.max(0, byteOffset));
    return { line, col: Math.max(0, Math.min(col, lineText.length)) };
  } catch {
    return undefined;
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function spawnEditor(
  executable: string,
  args: readonly string[],
  cwd: string | undefined,
  platform: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): Promise<number | NodeJS.Signals | null> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...args], {
      stdio: "inherit",
      cwd,
      env,
      shell: platform === "win32",
    });
    child.on("error", () => resolve(null));
    child.on("close", (code, signal) => resolve(code ?? signal));
  });
}

function failedExitMessage(exit: number | NodeJS.Signals): string {
  return `External editor exited with ${typeof exit === "number" ? `code ${exit}` : exit}; prompt unchanged`;
}

export async function editInExternalEditor(
  options: EditInExternalEditorOptions,
): Promise<ExternalEditorResult> {
  let directory: string | undefined;
  try {
    const tokens = tokenizeCommand(options.command);
    const [executable, ...editorArgs] = tokens;
    if (!executable) {
      return {
        status: "failed",
        message: `Failed to launch external editor: ${options.command}`,
      };
    }
    directory = mkdtempSync(join(tmpdir(), "pi-vimmode-editor-"));
    const filePath = join(directory, "prompt.md");
    writeFileSync(filePath, options.content, "utf-8");
    const cursorArgs = externalEditorCursorArgs(options.command, options.content, options.cursor);
    const cursorFilePath = isVimFamilyCommand(options.command)
      ? join(directory, "cursor.txt")
      : undefined;
    const exitCursorArgs = externalEditorExitCursorArgs(options.command);
    const env = cursorFilePath
      ? { ...process.env, [EXTERNAL_EDITOR_CURSOR_ENV]: cursorFilePath }
      : undefined;
    const exit = await spawnEditor(
      executable,
      [...editorArgs, ...cursorArgs, ...exitCursorArgs, filePath],
      options.cwd,
      options.platform ?? process.platform,
      env,
    );
    if (exit === null) {
      return {
        status: "failed",
        message: `Failed to launch external editor: ${options.command}`,
      };
    }
    if (exit !== 0) return { status: "failed", message: failedExitMessage(exit) };
    const content = stripBom(readFileSync(filePath, "utf-8")).replace(/\n$/, "");
    const cursor = cursorFilePath ? readExternalEditorCursor(cursorFilePath, content) : undefined;
    return cursor ? { status: "complete", content, cursor } : { status: "complete", content };
  } catch (error) {
    return {
      status: "failed",
      message: `External editor failed: ${error instanceof Error ? error.message : String(error)}; prompt unchanged`,
    };
  } finally {
    try {
      if (directory) rmSync(directory, { recursive: true, force: true });
    } catch {
      // Cleanup is best effort.
    }
  }
}
