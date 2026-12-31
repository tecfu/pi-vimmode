import { expect, test } from "bun:test";

import { findVisibleLinkTargets, readTranscriptScreenLines } from "../src/inline-link-hints.ts";

const OSC8 = "\x1b]8;;https://docs.dev/guide\x1b\\guide\x1b]8;;\x1b\\";

test("reads rendered screen rows limited to the transcript viewport", () => {
  const tui = {
    getScreenLines: () => ["row 0", "row 1", "prompt", "footer"],
    getPrimaryScrollView: () => ({ viewportHeight: 2 }),
  };
  expect(readTranscriptScreenLines(tui)).toEqual(["row 0", "row 1"]);
});

test("returns undefined when the renderer has no screen lines", () => {
  expect(readTranscriptScreenLines({})).toBeUndefined();
  expect(readTranscriptScreenLines(undefined)).toBeUndefined();
  expect(
    readTranscriptScreenLines({
      getScreenLines: () => {
        throw new Error("no screen");
      },
    }),
  ).toBeUndefined();
});

test("finds bare URLs at their visible columns after stripping ANSI styling", () => {
  const line = `\x1b[31msee\x1b[0m https://a.dev/1 and https://b.dev/2.`;
  const targets = findVisibleLinkTargets([line]);
  expect(targets.map((target) => [target.label, target.row, target.col, target.url])).toEqual([
    ["a", 0, 4, "https://a.dev/1"],
    ["b", 0, 24, "https://b.dev/2"],
  ]);
});

test("uses OSC 8 hyperlink targets and labels the start of their visible text", () => {
  const targets = findVisibleLinkTargets([`read ${OSC8} now`]);
  expect(targets).toEqual([{ label: "a", row: 0, col: 5, url: "https://docs.dev/guide" }]);
});

test("skips a bare URL already covered by an OSC 8 hyperlink", () => {
  const linked = `\x1b]8;;https://a.dev/1\x1b\\https://a.dev/1\x1b]8;;\x1b\\`;
  const targets = findVisibleLinkTargets([linked]);
  expect(targets).toEqual([{ label: "a", row: 0, col: 0, url: "https://a.dev/1" }]);
});

test("labels OSC 8 absolute file hrefs using the visible link text", () => {
  const href = "/home/base/Documents/GitHub/mise-browser/main.js:4211";
  const link = `\x1b]8;;${href}\x1b\\main.js\x1b]8;;\x1b\\`;
  const file = { path: "/home/base/Documents/GitHub/mise-browser/main.js", line: 4211 };
  const targets = findVisibleLinkTargets([`Fixed in ${link}:`], {
    resolveFile: (reference) => (reference === href ? file : undefined),
  });
  expect(targets).toEqual([{ label: "a", row: 0, col: 9, url: href, file }]);
});

test("ignores non-local OSC 8 schemes", () => {
  for (const href of ["mailto:dev@example.com", "javascript:alert(1)", "data:text/plain,hi"]) {
    const line = `\x1b]8;;${href}\x1b\\link\x1b]8;;\x1b\\`;
    expect(findVisibleLinkTargets([line], { resolveFile: () => ({ path: "/tmp/a" }) })).toEqual([]);
  }
});

test("labels every visible link and completes truncated ones from known URLs", () => {
  const line = `${OSC8} and https://keep.dev/x and https://tool.dev/only-on-screen`;
  const targets = findVisibleLinkTargets([line, "tail https://known.dev/very/long\u2026"], {
    knownUrls: ["https://keep.dev/x", "https://known.dev/very/long/path?q=1"],
    width: 100,
  });
  expect(targets.map((target) => target.url)).toEqual([
    "https://docs.dev/guide",
    "https://keep.dev/x",
    "https://tool.dev/only-on-screen",
    "https://known.dev/very/long/path?q=1",
  ]);

  const fileLink = "\x1b]8;;file:///tmp/a.txt\x1b\\a.txt\x1b]8;;\x1b\\";
  expect(findVisibleLinkTargets([fileLink])).toEqual([]);
});

test("joins a plain URL wrapped across rows into one target", () => {
  const width = 40;
  const pad = (text: string) => text + " ".repeat(Math.max(0, width - text.length));
  const lines = [
    pad(" https://github.com/tecfu/pi-vimmode/blob"),
    pad(" /main/src/inline-link-hints.ts#L1"),
    pad(" next https://b.dev/2"),
  ];
  const targets = findVisibleLinkTargets(lines);
  expect(targets).toEqual([
    {
      label: "a",
      row: 0,
      col: 1,
      url: "https://github.com/tecfu/pi-vimmode/blob/main/src/inline-link-hints.ts#L1",
    },
    { label: "b", row: 2, col: 6, url: "https://b.dev/2" },
  ]);
});

test("does not join a URL that ends before the right edge", () => {
  const width = 40;
  const pad = (text: string) => text + " ".repeat(Math.max(0, width - text.length));
  const targets = findVisibleLinkTargets([pad("see https://a.dev/1"), pad("and/more")]);
  expect(targets.map((target) => target.url)).toEqual(["https://a.dev/1"]);
});

test("labels an OSC 8 link wrapped across rows once", () => {
  const url = "https://github.com/tecfu/pi-vimmode/blob/main/README.md";
  const link = (text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
  const targets = findVisibleLinkTargets([` ${link(url.slice(0, 30))}`, ` ${link(url.slice(30))}`]);
  expect(targets).toEqual([{ label: "a", row: 0, col: 1, url }]);
});

test("reads the visible viewport from Pi's regular-mode renderer", () => {
  const tui = {
    previousLines: ["scrolled away", "row 0", "row 1", "prompt"],
    terminal: { rows: 3 },
  };
  expect(readTranscriptScreenLines(tui)).toEqual(["row 0", "row 1", "prompt"]);
  expect(readTranscriptScreenLines({ previousLines: ["a"], terminal: { rows: 5 } })).toEqual(["a"]);
  expect(readTranscriptScreenLines({ previousLines: ["a"] })).toBeUndefined();
});

test("assigns labels in reading order and caps at 52 targets", () => {
  const lines = Array.from({ length: 60 }, (_, index) => `https://example.com/${index}`);
  const targets = findVisibleLinkTargets(lines);
  expect(targets).toHaveLength(52);
  expect(targets[0]).toMatchObject({ label: "a", row: 0, url: "https://example.com/0" });
  expect(targets[25]).toMatchObject({ label: "z", row: 25 });
  expect(targets[26]).toMatchObject({ label: "A", row: 26 });
  expect(targets[51]).toMatchObject({ label: "Z", row: 51 });
});

// Pi 1.11+ renders a Markdown link to an existing file as an OSC 8 `file://`
// link with the line suffix dropped, and with `markdown.showLinkUrls` prints
// ` (target)` right after a clickable link.
const osc8 = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
const ROOT = process.platform === "win32" ? "C:/w" : "/w";
const FILE_URL = process.platform === "win32" ? "file:///C:/w/src/a.ts" : "file:///w/src/a.ts";
const fakeResolve = (reference: string) => {
  const match = /^(?:file:\/\/\/?)?(.*?)(?::(\d+))?$/.exec(reference)!;
  const raw = match[1]!;
  const path = raw.startsWith("src/") ? `${ROOT}/${raw}` : raw.replace(/^\/(?=[A-Z]:)/, "");
  if (!path.endsWith("src/a.ts")) return undefined;
  return { path, line: match[2] ? Number(match[2]) : undefined };
};

test("restores the line Pi dropped from a Markdown file link, from the session", () => {
  const targets = findVisibleLinkTargets([`see ${osc8(FILE_URL, "parser")} now`], {
    resolveFile: fakeResolve,
    knownFileLinks: ["src/a.ts:3", "src/a.ts:42", "src/other.ts:9"],
  });
  expect(targets.map((target) => [target.label, target.col, target.file])).toEqual([
    ["a", 4, { path: `${ROOT}/src/a.ts`, line: 42 }],
  ]);
});

test("keeps a file link without a line when the session has none for it", () => {
  const targets = findVisibleLinkTargets([osc8(FILE_URL, "parser")], {
    resolveFile: fakeResolve,
    knownFileLinks: ["src/other.ts:9"],
  });
  expect(targets.map((target) => target.file?.line)).toEqual([undefined]);
});

test("labels a link once when Pi prints its target beside it (showLinkUrls)", () => {
  const line =
    `${osc8(FILE_URL, "parser")} (src/a.ts:42) and ` +
    `${osc8("https://x.dev/a", "docs")} (https://x.dev/a)`;
  const targets = findVisibleLinkTargets([line], { resolveFile: fakeResolve });
  expect(
    targets.map((target) => [target.label, target.col, target.url, target.file?.line]),
  ).toEqual([
    ["a", 0, FILE_URL, 42],
    ["b", 25, "https://x.dev/a", undefined],
  ]);
});
