import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { findPathSpans, parseFileReference, resolveFileReference } from "../src/file-links.ts";

const texts = (line: string) => findPathSpans(line).map((span) => span.text);

test("finds absolute, home, relative and file URL references with line suffixes", () => {
  expect(texts("edit C:\\Users\\me\\a.ts:12 and /home/me/b.md")).toEqual([
    "C:\\Users\\me\\a.ts:12",
    "/home/me/b.md",
  ]);
  expect(texts("see `src/vim-editor.ts:1042:5`, ~/notes/todo.md.")).toEqual([
    "src/vim-editor.ts:1042:5",
    "~/notes/todo.md",
  ]);
  expect(texts("open file:///C:/repo/x.ts#L7 or README.md:3")).toEqual([
    "file:///C:/repo/x.ts#L7",
    "README.md:3",
  ]);
});

test("does not read paths out of http(s) URLs", () => {
  expect(texts("https://github.com/tecfu/pi-vimmode/blob/main/src/a.ts and src/b.ts")).toEqual([
    "src/b.ts",
  ]);
});

test("parses line and column from path suffixes and file URL anchors", () => {
  expect(parseFileReference("src/a.ts:12:5")).toEqual({ path: "src/a.ts", line: 12, col: 5 });
  expect(parseFileReference("src/a.ts")).toEqual({ path: "src/a.ts" });
  const path = resolve("/tmp/a b.ts");
  expect(parseFileReference(`${pathToFileURL(path).href}#L7`)).toEqual({ path, line: 7 });
});

test("resolves existing files and explicit anchored references that do not exist yet", () => {
  const existing = new Set([resolve("/repo", "src/a.ts"), resolve("/home/me", "notes.md")]);
  const isFile = (path: string) => existing.has(path);
  const options = { cwd: "/repo", home: "/home/me", isFile };
  expect(resolveFileReference("src/a.ts:12", options)).toEqual({
    path: resolve("/repo", "src/a.ts"),
    line: 12,
  });
  expect(resolveFileReference("~/notes.md", options)?.path).toBe(resolve("/home/me", "notes.md"));
  expect(resolveFileReference("~/.pi/agent/pi-blackhole/diag.log", options)).toEqual({
    path: resolve("/home/me", ".pi/agent/pi-blackhole/diag.log"),
  });
  expect(resolveFileReference("/var/log/new.log:8", options)).toEqual({
    path: "/var/log/new.log",
    line: 8,
  });
  expect(resolveFileReference("./new.log", options)?.path).toBe(resolve("/repo", "new.log"));
  expect(resolveFileReference("file:///tmp/missing.log#L3", options)).toEqual({
    path: "/tmp/missing.log",
    line: 3,
  });
  expect(resolveFileReference("src/missing.ts", options)).toBeUndefined();
  expect(resolveFileReference("and/or", options)).toBeUndefined();
});

test("resolves Git Bash drive paths on Windows", () => {
  const isFile = (path: string) => path === "C:/Users/me/a.ts";
  expect(
    resolveFileReference("/c/Users/me/a.ts:3", { cwd: "C:/x", platform: "win32", isFile }),
  ).toEqual({ path: "C:/Users/me/a.ts", line: 3 });
});
