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

test("filters targets to allowed URLs and ignores non-http OSC 8 links", () => {
  const line = `${OSC8} and https://keep.dev/x and https://drop.dev/y`;
  const targets = findVisibleLinkTargets([line], {
    allowedUrls: new Set(["https://docs.dev/guide", "https://keep.dev/x"]),
  });
  expect(targets.map((target) => target.url)).toEqual([
    "https://docs.dev/guide",
    "https://keep.dev/x",
  ]);

  const fileLink = "\x1b]8;;file:///tmp/a.txt\x1b\\a.txt\x1b]8;;\x1b\\";
  expect(findVisibleLinkTargets([fileLink])).toEqual([]);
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
