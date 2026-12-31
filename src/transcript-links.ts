import { execFile } from "node:child_process";
import { platform } from "node:os";

/**
 * Link extraction for transcript-window hints: URLs mentioned anywhere in
 * the chat (assistant text, tool results, user prompts already sent) plus
 * URLs still sitting in the prompt buffer when the hint is invoked.
 */

const MARKDOWN_LINK_RE = /\[[^\]]*\]\(\s*([^)\s]+)\s*\)/g;
const BARE_URL_RE = /https?:\/\/[^\s<>"'`]+/g;

function countChar(text: string, ch: string): number {
  return text.split(ch).length - 1;
}

function trimTrailingUrl(url: string): string {
  let result = url;
  for (;;) {
    const last = result.at(-1);
    if (!last) return result;
    if (".,;:!?\u2026".includes(last)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(result, ")") > countChar(result, "(")) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(result, "]") > countChar(result, "[")) {
      result = result.slice(0, -1);
      continue;
    }
    return result;
  }
}

export type BareUrlSpan = { index: number; length: number; url: string };

/** Bare http(s) URLs in `text`, with their character offsets and trimmed lengths. */
export function findBareUrlSpans(text: string): BareUrlSpan[] {
  const spans: BareUrlSpan[] = [];
  for (const match of text.matchAll(BARE_URL_RE)) {
    const url = trimTrailingUrl(match[0]);
    if (url.length === 0) continue;
    spans.push({ index: match.index ?? 0, length: url.length, url });
  }
  return spans;
}

/** Every http(s) URL in `text`, in order of appearance, duplicates removed. */
export function extractLinksFromText(text: string): string[] {
  const found: { index: number; url: string }[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const target = (match[1] ?? "").replace(/^<|>$/g, "");
    if (target.startsWith("http")) found.push({ index: match.index, url: trimTrailingUrl(target) });
  }
  for (const match of text.matchAll(BARE_URL_RE)) {
    found.push({ index: match.index, url: trimTrailingUrl(match[0]) });
  }
  found.sort((left, right) => left.index - right.index);
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const { url } of found) {
    if (url.length > 0 && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

function collectText(value: unknown, out: string[], key?: string): void {
  if (typeof value === "string") {
    if (key === undefined || key === "text" || key === "content") out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, key);
    return;
  }
  if (value && typeof value === "object") {
    for (const [field, fieldValue] of Object.entries(value)) collectText(fieldValue, out, field);
  }
}

/** URLs from session branch entries: every message text and tool-result text, in branch order. */
export function extractTranscriptLinks(entries: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) collectText(entry, texts);
  return extractLinksFromText(texts.join("\n"));
}

const LINE_ANCHOR_RE = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i;
const LINE_SUFFIX_RE = /:\d+(?::\d+)?$/;

/**
 * Markdown link targets that name a local file *with a line*, spelled
 * `path:line[:col]` (`#Lline[Ccol]` and `#La-Lb` ranges become `path:line[:col]`).
 * Pi 1.11+ renders such a link as an OSC 8 `file://` link and drops the line
 * (`resolveLinkUrl`), so the transcript text is the only place it survives.
 */
export function extractFileLinkTargets(text: string): string[] {
  const targets: string[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const raw = (match[1] ?? "").replace(/^<|>$/g, "");
    if (/^(https?|mailto):/i.test(raw)) continue;
    const anchor = LINE_ANCHOR_RE.exec(raw);
    const target = anchor
      ? `${raw.slice(0, anchor.index)}:${anchor[1]}${anchor[2] ? `:${anchor[2]}` : ""}`
      : raw;
    if (LINE_SUFFIX_RE.test(target) && !targets.includes(target)) targets.push(target);
  }
  return targets;
}

/** File link targets with a line from session branch entries, in branch order. */
export function extractTranscriptFileLinks(entries: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) collectText(entry, texts);
  return extractFileLinkTargets(texts.join("\n"));
}

/** Concatenate link lists, keeping first occurrences. */
export function mergeLinkLists(...lists: readonly (readonly string[])[]): string[] {
  const merged: string[] = [];
  for (const list of lists) {
    for (const url of list) {
      if (!merged.includes(url)) merged.push(url);
    }
  }
  return merged;
}

export type LinkOpener = (url: string) => void;

let linkOpenerForTesting: LinkOpener | undefined;

export function setLinkOpenerForTesting(opener: LinkOpener | undefined): void {
  linkOpenerForTesting = opener;
}

/** Opens a URL with the platform handler. Never throws; a missing opener is not fatal. */
export function openExternalLink(url: string): void {
  if (linkOpenerForTesting) {
    linkOpenerForTesting(url);
    return;
  }
  const os = platform();
  const invocation: [string, string[]] =
    os === "darwin"
      ? ["open", [url]]
      : os === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    execFile(invocation[0], invocation[1], { windowsHide: true }, () => {});
  } catch {
    // The yank already happened; a missing opener only loses the open.
  }
}
