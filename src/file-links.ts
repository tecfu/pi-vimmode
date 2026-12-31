import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findBareUrlSpans } from "./transcript-links.ts";

/**
 * Local file references in chat output: absolute Windows or POSIX paths,
 * `~/` and relative paths with a directory, `file://` URLs, each with an
 * optional `:line[:col]` (or `#Lline` on a file URL). Explicit anchored
 * references (`~/`, absolute, `./`/`../`, `file:`) count even before the file
 * exists, so logs mentioned in changelog entries remain openable; ambiguous
 * relative references only count when they name an existing file, which is
 * what keeps prose like `and/or` from getting a hint.
 */

export type FileLocation = { path: string; line?: number; col?: number };

export type PathSpan = { index: number; length: number; text: string };

const PATH_CHARS = String.raw`[\w.@+~-]`;
const PATH_RE = new RegExp(
  String.raw`(?<![\w/\\:~.@+-])` +
    String.raw`(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?` +
    `${PATH_CHARS}+(?:[\\\\/]${PATH_CHARS}+)+` +
    String.raw`(?::\d+(?::\d+)?)?`,
  "g",
);
const FILE_NAME_WITH_LINE_RE = /(?<![\w/\\:~.@+-])[\w.@+-]+\.\w+:\d+(?::\d+)?/g;
const FILE_URL_RE = /file:\/\/[^\s<>"'`)\]]+/gi;
const LOCATION_SUFFIX_RE = /^(.*?)(?::(\d+)(?::(\d+))?)?$/s;

function trimTrailingPunctuation(text: string): string {
  return text.replace(/[.,;:!?\u2026]+$/, "");
}

function overlaps(span: PathSpan, taken: readonly PathSpan[]): boolean {
  return taken.some(
    (other) => span.index < other.index + other.length && other.index < span.index + span.length,
  );
}

function collectSpans(text: string, pattern: RegExp, taken: PathSpan[]): void {
  for (const match of text.matchAll(pattern)) {
    const trimmed = trimTrailingPunctuation(match[0]);
    if (trimmed.length === 0) continue;
    const span = { index: match.index ?? 0, length: trimmed.length, text: trimmed };
    if (!overlaps(span, taken)) taken.push(span);
  }
}

/** Candidate file references in plain text, outside any http(s) URL, in reading order. */
export function findPathSpans(text: string): PathSpan[] {
  const urls: PathSpan[] = findBareUrlSpans(text).map((url) => ({ ...url, text: url.url }));
  const spans: PathSpan[] = [];
  const taken = [...urls];
  for (const pattern of [FILE_URL_RE, PATH_RE, FILE_NAME_WITH_LINE_RE]) {
    const before = taken.length;
    collectSpans(text, pattern, taken);
    spans.push(...taken.slice(before));
  }
  return spans.sort((left, right) => left.index - right.index);
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseFileUrl(text: string): FileLocation | undefined {
  const anchor = /#L(\d+)(?:C(\d+))?$/i.exec(text);
  const bare = anchor ? text.slice(0, anchor.index) : text.replace(/#.*$/, "");
  try {
    return {
      path: fileURLToPath(bare),
      line: positiveInteger(anchor?.[1]),
      col: positiveInteger(anchor?.[2]),
    };
  } catch {
    return undefined;
  }
}

function parsePathText(text: string): FileLocation {
  const match = LOCATION_SUFFIX_RE.exec(text);
  return {
    path: match?.[1] ?? text,
    line: positiveInteger(match?.[2]),
    col: positiveInteger(match?.[3]),
  };
}

/** Parses a reference without touching the filesystem. */
export function parseFileReference(text: string): FileLocation | undefined {
  return /^file:/i.test(text) ? parseFileUrl(text) : parsePathText(text);
}

export type ResolveFileReferenceOptions = {
  cwd: string;
  home?: string;
  platform?: NodeJS.Platform;
  isFile?: (path: string) => boolean;
};

function isExplicitFileReference(text: string): boolean {
  return /^(?:file:|~[\\/]|\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/i.test(text);
}

function defaultIsFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function candidatePaths(path: string, options: ResolveFileReferenceOptions): string[] {
  const home = options.home ?? homedir();
  if (/^~[\\/]/.test(path)) return [resolve(home, path.slice(2))];
  const candidates = [isAbsolute(path) ? path : resolve(options.cwd, path)];
  // Git Bash spells C:\x as /c/x; tool output on Windows often carries that form.
  const msys = /^\/([A-Za-z])\/(.*)$/.exec(path);
  if ((options.platform ?? process.platform) === "win32" && msys) {
    candidates.unshift(`${msys[1]!.toUpperCase()}:/${msys[2]}`);
  }
  return candidates;
}

/** The file a reference names (an explicit anchored path may not exist yet), or undefined. */
export function resolveFileReference(
  text: string,
  options: ResolveFileReferenceOptions,
): FileLocation | undefined {
  const parsed = parseFileReference(text);
  if (!parsed || parsed.path === "") return undefined;
  const isFile = options.isFile ?? defaultIsFile;
  const candidates = candidatePaths(parsed.path, options);
  const existing = candidates.find((candidate) => isFile(candidate));
  if (existing !== undefined) return { ...parsed, path: existing };
  if (!isExplicitFileReference(text)) return undefined;
  return { ...parsed, path: candidates[0]! };
}
