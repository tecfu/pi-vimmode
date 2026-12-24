import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import {
  editInExternalEditor,
  externalEditorCursorArgs,
  externalEditorExitCursorArgs,
  createExecutableFinder,
  fileEditorArgs,
  loadExternalEditorCommand,
  resolveExternalEditorCommand,
  resolveFileEditorCommand,
} from "../src/external-editor.ts";

const FAKE_EDITOR_SCRIPT = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_EDITOR_ARGS) writeFileSync(process.env.FAKE_EDITOR_ARGS, args.join("\\n"));
const file = args.at(-1);
if (file && process.env.FAKE_EDITOR_READ) {
  writeFileSync(process.env.FAKE_EDITOR_READ, readFileSync(file, "utf8"));
}
const exitCode = Number(process.env.FAKE_EDITOR_EXIT ?? "0");
if (exitCode !== 0) process.exit(exitCode);
if (file && process.env.FAKE_EDITOR_WRITE !== undefined) {
  writeFileSync(file, process.env.FAKE_EDITOR_WRITE);
}
if (file && process.env.FAKE_EDITOR_CURSOR !== undefined && process.env.PI_VIMMODE_CURSOR_FILE) {
  writeFileSync(process.env.PI_VIMMODE_CURSOR_FILE, process.env.FAKE_EDITOR_CURSOR);
}
`;

function createFakeEditor(name = "nvim"): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), "pi-vimmode-fake-editor-"));
  const path = join(directory, name);
  writeFileSync(path, FAKE_EDITOR_SCRIPT, "utf8");
  chmodSync(path, 0o755);
  return { directory, path };
}

async function withEnv<T>(
  values: Record<string, string | undefined>,
  run: () => Promise<T> | T,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("external editor command follows Pi precedence", () => {
  expect(
    resolveExternalEditorCommand(
      { externalEditor: "nvim" },
      { VISUAL: "vim", EDITOR: "nano" },
      "linux",
    ),
  ).toBe("nvim");
  expect(resolveExternalEditorCommand({}, { VISUAL: "vim", EDITOR: "nano" }, "linux")).toBe("vim");
  expect(resolveExternalEditorCommand({}, { EDITOR: "nano" }, "linux")).toBe("nano");
  expect(resolveExternalEditorCommand({}, {}, "win32")).toBe("notepad");
  expect(resolveExternalEditorCommand({}, {}, "linux")).toBe("nano");
});

test("loadExternalEditorCommand reads Pi global settings and respects project trust", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-vimmode-editor-settings-"));
  const cwd = join(directory, "project");
  try {
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ externalEditor: "nvim" }));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ externalEditor: "project-editor" }),
    );
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = directory;
    try {
      expect(loadExternalEditorCommand({ cwd })).toBe("nvim");
      expect(loadExternalEditorCommand({ cwd, projectTrusted: true })).toBe("project-editor");
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Vim-family editors receive a 1-based line and byte-column cursor argument", () => {
  expect(externalEditorCursorArgs("nvim", "alpha\nbeta gamma", { line: 1, col: 2 })).toEqual([
    "+call cursor(2,3)",
  ]);
  expect(externalEditorCursorArgs("/usr/bin/vim -u NONE", "βeta", { line: 0, col: 1 })).toEqual([
    "+call cursor(1,3)",
  ]);
  expect(externalEditorCursorArgs("code --wait", "alpha", { line: 0, col: 1 })).toEqual([]);
  expect(externalEditorCursorArgs("nvim", "alpha", undefined)).toEqual([]);
});

test("Vim-family editors receive an exit hook that records the final cursor", () => {
  expect(externalEditorExitCursorArgs("nvim")).toEqual([
    "+autocmd VimLeavePre * call writefile([line('.') . ':' . col('.') . ':' . mode(1)], $PI_VIMMODE_CURSOR_FILE)",
  ]);
  expect(externalEditorExitCursorArgs("code --wait")).toEqual([]);
});

test("external editor receives prompt text and cursor, then saved text is returned", async () => {
  const fake = createFakeEditor("nvim");
  const outputDirectory = mkdtempSync(join(tmpdir(), "pi-vimmode-editor-output-"));
  const argsLog = join(outputDirectory, "args.log");
  const readLog = join(outputDirectory, "read.log");
  try {
    const result = await withEnv(
      {
        FAKE_EDITOR_ARGS: argsLog,
        FAKE_EDITOR_READ: readLog,
        FAKE_EDITOR_WRITE: "updated prompt\n",
      },
      () =>
        editInExternalEditor({
          command: fake.path,
          content: "alpha\nbeta gamma",
          cursor: { line: 1, col: 2 },
          cwd: outputDirectory,
        }),
    );
    expect(result).toEqual({ status: "complete", content: "updated prompt" });
    const args = readFileSync(argsLog, "utf8").split("\n");
    expect(args[0]).toBe("+call cursor(2,3)");
    expect(args[1]).toContain("autocmd VimLeavePre");
    expect(args[2]).toContain("prompt.md");
    expect(existsSync(args[2]!)).toBe(false);
    expect(readFileSync(readLog, "utf8")).toBe("alpha\nbeta gamma");
  } finally {
    rmSync(fake.directory, { recursive: true, force: true });
    rmSync(outputDirectory, { recursive: true, force: true });
  }
});

test("external editor exit cursor is returned with the saved text", async () => {
  const fake = createFakeEditor("nvim");
  const outputDirectory = mkdtempSync(join(tmpdir(), "pi-vimmode-editor-cursor-"));
  try {
    const normalMode = await withEnv(
      {
        FAKE_EDITOR_WRITE: "updated prompt\nsecond line\n",
        FAKE_EDITOR_CURSOR: "2:4:n\n",
      },
      () =>
        editInExternalEditor({
          command: fake.path,
          content: "alpha\nbeta gamma",
          cursor: { line: 0, col: 0 },
          cwd: outputDirectory,
        }),
    );
    expect(normalMode).toEqual({
      status: "complete",
      content: "updated prompt\nsecond line",
      cursor: { line: 1, col: 3 },
    });

    const insertMode = await withEnv(
      {
        FAKE_EDITOR_WRITE: "βeta",
        FAKE_EDITOR_CURSOR: "1:5:i",
      },
      () =>
        editInExternalEditor({
          command: fake.path,
          content: "alpha",
          cwd: outputDirectory,
        }),
    );
    expect(insertMode).toEqual({
      status: "complete",
      content: "βeta",
      cursor: { line: 0, col: 4 },
    });
  } finally {
    rmSync(fake.directory, { recursive: true, force: true });
    rmSync(outputDirectory, { recursive: true, force: true });
  }
});

test("external editor failure leaves the prompt unchanged", async () => {
  const fake = createFakeEditor("nvim");
  const outputDirectory = mkdtempSync(join(tmpdir(), "pi-vimmode-editor-failure-"));
  try {
    const failedExit = await withEnv({ FAKE_EDITOR_EXIT: "7" }, () =>
      editInExternalEditor({
        command: fake.path,
        content: "alpha",
        cursor: { line: 0, col: 1 },
        cwd: outputDirectory,
      }),
    );
    expect(failedExit.status).toBe("failed");
    expect(failedExit.status === "failed" ? failedExit.message : "").toContain("code 7");

    const missing = await editInExternalEditor({
      command: join(fake.directory, "missing-editor"),
      content: "alpha",
    });
    expect(missing.status).toBe("failed");
    expect(missing.status === "failed" ? missing.message : "").toContain("Failed to launch");
  } finally {
    rmSync(fake.directory, { recursive: true, force: true });
    rmSync(outputDirectory, { recursive: true, force: true });
  }
});

test("file editor prefers the configured editor, then nvim or vim found on PATH", () => {
  expect(resolveFileEditorCommand({ externalEditor: "code -w" }, {}, () => undefined)).toBe(
    "code -w",
  );
  expect(resolveFileEditorCommand({}, { EDITOR: "hx" }, () => undefined)).toBe("hx");
  const found = (name: string) => (name === "vim" ? "C:\\Program Files\\Vim\\vim.exe" : undefined);
  expect(resolveFileEditorCommand({}, {}, found)).toBe('"C:\\Program Files\\Vim\\vim.exe"');
  expect(resolveFileEditorCommand({}, {}, () => undefined)).toBeUndefined();
});

test("executable finder reaches Git for Windows' vim beside git.exe", () => {
  const files = new Set([
    win32.join("C:\\Git\\cmd", "git.exe"),
    win32.join("C:\\Git", "usr", "bin", "vim.exe"),
  ]);
  const find = createExecutableFinder(
    { PATH: "C:\\Windows;C:\\Git\\cmd", PATHEXT: ".EXE" },
    "win32",
    (path) => files.has(path),
  );
  expect(find("vim")).toBe(win32.join("C:\\Git", "usr", "bin", "vim.exe"));
  expect(find("nvim")).toBeUndefined();
});

test("file editor arguments jump to the line in Vim-family editors only", () => {
  expect(fileEditorArgs("nvim", { path: "/r/a.ts", line: 12, col: 5 })).toEqual([
    "+call cursor(12,5)",
    "/r/a.ts",
  ]);
  expect(fileEditorArgs('"C:/Vim/vim.exe"', { path: "a.ts", line: 3 })).toEqual([
    "+call cursor(3,1)",
    "a.ts",
  ]);
  expect(fileEditorArgs("vim", { path: "a.ts" })).toEqual(["a.ts"]);
  expect(fileEditorArgs("notepad", { path: "a.ts", line: 3 })).toEqual(["a.ts"]);
});
