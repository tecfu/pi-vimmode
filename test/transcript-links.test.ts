import { afterEach, expect, test } from "bun:test";

import {
  extractFileLinkTargets,
  extractLinksFromText,
  extractTranscriptFileLinks,
  extractTranscriptLinks,
  mergeLinkLists,
  openExternalLink,
  setLinkOpenerForTesting,
} from "../src/transcript-links.ts";

afterEach(() => setLinkOpenerForTesting(undefined));

test("extracts bare URLs in order and dedupes repeats", () => {
  const urls = extractLinksFromText(
    "see https://example.com/a and http://pi.dev/docs, then https://example.com/a again",
  );
  expect(urls).toEqual(["https://example.com/a", "http://pi.dev/docs"]);
});

test("extracts markdown link destinations and trims trailing punctuation", () => {
  const urls = extractLinksFromText(
    "read [the guide](https://example.com/guide). Or(https://example.com/paren) now, or https://x.dev/a.",
  );
  expect(urls).toEqual([
    "https://example.com/guide",
    "https://example.com/paren",
    "https://x.dev/a",
  ]);
});

test("keeps balanced parentheses inside a URL", () => {
  expect(extractLinksFromText("https://en.wikipedia.org/wiki/Foo_(bar) done")).toEqual([
    "https://en.wikipedia.org/wiki/Foo_(bar)",
  ]);
});

test("extracts links from session entry text and tool results, ignoring ids and thinking", () => {
  const entries = [
    { id: "1", type: "message", message: { role: "user", content: "check https://a.dev/1" } },
    {
      id: "2",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "maybe https://ignored.dev/x" },
          { type: "text", text: "found https://b.dev/2 and [docs](https://b.dev/3)" },
        ],
      },
    },
    {
      id: "3",
      type: "message",
      message: {
        role: "toolResult",
        content: [{ type: "text", text: "fetched https://c.dev/4" }],
      },
    },
  ];
  expect(extractTranscriptLinks(entries)).toEqual([
    "https://a.dev/1",
    "https://b.dev/2",
    "https://b.dev/3",
    "https://c.dev/4",
  ]);
});

test("mergeLinkLists dedupes across lists keeping first occurrences", () => {
  expect(mergeLinkLists(["https://a.dev"], ["https://b.dev", "https://a.dev"])).toEqual([
    "https://a.dev",
    "https://b.dev",
  ]);
});

test("openExternalLink uses the injected opener when set", () => {
  const opened: string[] = [];
  setLinkOpenerForTesting((url) => opened.push(url));
  openExternalLink("https://example.com");
  expect(opened).toEqual(["https://example.com"]);
});

test("extracts Markdown file link targets that carry a line, normalizing #L anchors", () => {
  const text = [
    "[a](src/a.ts:42) [b](<src/b.ts:3:7>) [c](src/c.ts#L10C2) [d](src/d.ts#L5-L9)",
    "[no line](src/e.ts) [web](https://x.dev/f.ts:1) [mail](mailto:a@b.c) [dup](src/a.ts:42)",
  ].join("\n");
  expect(extractFileLinkTargets(text)).toEqual([
    "src/a.ts:42",
    "src/b.ts:3:7",
    "src/c.ts:10:2",
    "src/d.ts:5",
  ]);
});

test("extracts file link targets from session branch entries", () => {
  const entries = [{ message: { content: [{ type: "text", text: "see [x](lib/x.ts:8)" }] } }];
  expect(extractTranscriptFileLinks(entries)).toEqual(["lib/x.ts:8"]);
});
