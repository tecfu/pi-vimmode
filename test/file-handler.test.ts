import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { shouldUseDefaultApp } from "../src/file-handler.ts";

test("routes document, drawing, media and archive types to the default app", () => {
  expect(shouldUseDefaultApp("/tmp/drawing.pdf")).toBe(true);
  expect(shouldUseDefaultApp("/tmp/drawing.SVG")).toBe(true);
  expect(shouldUseDefaultApp("/tmp/photo.png")).toBe(true);
  expect(shouldUseDefaultApp("/tmp/manual.docx")).toBe(true);
  expect(shouldUseDefaultApp("/tmp/model.step")).toBe(true);
  expect(shouldUseDefaultApp("/tmp/archive.zip")).toBe(true);
});

test("keeps text and source files in the editor", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-vimmode-file-handler-"));
  try {
    mkdirSync(join(cwd, "src"));
    const files: Record<string, string | Buffer> = {
      "src/a.ts": "export const a = 1;\n",
      "README.md": "# notes\n",
      "data.json": '{"ok":true}\n',
      "notes.txt": "plain text\n",
      "unknown.dat": "still text\n",
      "binary.dat": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      empty: "",
    };
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(cwd, name), content);
    }
    expect(shouldUseDefaultApp(join(cwd, "src/a.ts"))).toBe(false);
    expect(shouldUseDefaultApp(join(cwd, "README.md"))).toBe(false);
    expect(shouldUseDefaultApp(join(cwd, "data.json"))).toBe(false);
    expect(shouldUseDefaultApp(join(cwd, "notes.txt"))).toBe(false);
    expect(shouldUseDefaultApp(join(cwd, "unknown.dat"))).toBe(false);
    expect(shouldUseDefaultApp(join(cwd, "binary.dat"))).toBe(true);
    expect(shouldUseDefaultApp(join(cwd, "empty"))).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
