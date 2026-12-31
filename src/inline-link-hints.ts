import { getOsc8LinkAtColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { FileLocation } from "./file-links.ts";

import { findPathSpans } from "./file-links.ts";
import { LINK_HINT_LABELS } from "./link-hints-overlay.ts";
import { findBareUrlSpans } from "./transcript-links.ts";

/**
 * In-place link hints over Pi's rendered transcript.
 *
 * Pi's renderers keep the last frame but do not expose it through the public
 * TUI interface: fullscreen (TuiAltScreen) has `getScreenLines()` plus the
 * primary scroll view, and regular mode (TuiMainScreen) keeps `previousLines`.
 * Keep those lookups in one feature-detected adapter so a future Pi change
 * degrades to the overlay list instead of breaking the editor.
 *
 * Every http(s) link visible on screen gets a label, not only the ones that
 * appear verbatim in session text: a URL in a tool call, a truncated tool
 * row, or a URL wrapped across rows is still what the user is looking at.
 */

export type VisibleLinkTarget = {
  row: number;
  col: number;
  /** The URL to open, or the file reference as shown on screen. */
  url: string;
  label: string;
  /** Set when the target is a local file rather than a web link. */
  file?: FileLocation;
};

type TranscriptScreenTui = {
  getScreenLines?: () => unknown;
  getPrimaryScrollView?: () => unknown;
  previousLines?: unknown;
  terminal?: { rows?: unknown };
};

/** A wrapped URL is cut at most this many columns before the row's right edge. */
const WRAP_EDGE_SLACK = 4;
/** Shortest visible URL prefix that may resolve to a longer known URL. */
const MIN_PREFIX_LENGTH = 12;
const URL_CONTINUATION_RE = /^[^\s<>"'`]+/;

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function isLocalFileHref(url: string): boolean {
  if (/^file:\/\//i.test(url) || /^~[\\/]/.test(url)) return true;
  if (/^(?:[\\/]|[A-Za-z]:[\\/]|\.{1,2}[\\/])/.test(url)) return true;
  if (/^[\w.@+~-]+(?:[\\/][\w.@+~-]+)+(?::\d+(?::\d+)?)?$/.test(url)) return true;
  return /^[\w.@+~-]+\.[\w.-]+(?::\d+(?::\d+)?)?$/.test(url);
}

function isHintableOsc8(url: string): boolean {
  return isHttpUrl(url) || isLocalFileHref(url);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((line) => typeof line === "string");
}

function callSafely(fn: () => unknown): unknown {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function transcriptViewportHeight(renderer: TranscriptScreenTui): number | undefined {
  if (typeof renderer.getPrimaryScrollView !== "function") return undefined;
  const scrollView = callSafely(() => renderer.getPrimaryScrollView!()) as
    | { viewportHeight?: unknown }
    | undefined;
  const height = scrollView?.viewportHeight;
  return typeof height === "number" && Number.isFinite(height) && height >= 0
    ? Math.floor(height)
    : undefined;
}

function fullscreenScreenLines(renderer: TranscriptScreenTui): string[] | undefined {
  const raw = callSafely(() => renderer.getScreenLines!());
  if (!isStringArray(raw)) return undefined;
  const height = transcriptViewportHeight(renderer);
  return height === undefined ? raw : raw.slice(0, height);
}

/**
 * Regular mode keeps the whole rendered buffer; the terminal shows its last
 * `rows` lines, and overlay rows are relative to that viewport.
 */
function regularScreenLines(renderer: TranscriptScreenTui): string[] | undefined {
  const lines = renderer.previousLines;
  const rows = renderer.terminal?.rows;
  if (!isStringArray(lines) || typeof rows !== "number" || !Number.isFinite(rows) || rows <= 0) {
    return undefined;
  }
  return lines.slice(Math.max(0, lines.length - Math.floor(rows)));
}

/** Last rendered screen rows, or undefined when the renderer cannot provide them. */
export function readTranscriptScreenLines(tui: unknown): string[] | undefined {
  const renderer = tui as TranscriptScreenTui | null | undefined;
  if (!renderer) return undefined;
  if (typeof renderer.getScreenLines === "function") return fullscreenScreenLines(renderer);
  return regularScreenLines(renderer);
}

type Osc8Span = { start: number; end: number; url: string };

function findOsc8Spans(line: string, width: number): Osc8Span[] {
  const spans: Osc8Span[] = [];
  let start = 0;
  let activeUrl: string | undefined;
  for (let column = 0; column <= width; column++) {
    const raw = column < width ? getOsc8LinkAtColumn(line, column) : undefined;
    const url = raw !== undefined && isHintableOsc8(raw) ? raw : undefined;
    if (url === activeUrl) continue;
    if (activeUrl !== undefined) spans.push({ start, end: column, url: activeUrl });
    activeUrl = url;
    start = column;
  }
  return spans;
}

type ScreenRow = { plain: string; width: number; osc8: Osc8Span[] };

function toScreenRow(line: string): ScreenRow {
  const width = visibleWidth(line);
  return {
    plain: stripTerminalSequences(line),
    width,
    osc8: width > 0 ? findOsc8Spans(line, width) : [],
  };
}

/** Without the terminal width, the widest row approximates it: rendered rows are padded to it. */
function screenWidth(rows: readonly ScreenRow[]): number {
  return rows.reduce((max, row) => Math.max(max, row.width), 0);
}

type LineLinkSpan = {
  col: number;
  url: string;
  kind: "url" | "file";
  /** The ` (target)` Pi printed after this file link, which keeps its line. */
  printed?: string;
};

/** A plain URL that runs to the row's right edge continues at the start of the next row. */
function joinWrappedUrl(
  rows: readonly ScreenRow[],
  row: number,
  url: string,
  endIndex: number,
  width: number,
): string {
  let joined = url;
  let current = rows[row];
  let end = endIndex;
  for (let next = row + 1; current && next < rows.length; next++) {
    const rest = current.plain.slice(end);
    const edge = visibleWidth(current.plain.slice(0, end));
    if (rest.trim() !== "" || edge < width - WRAP_EDGE_SLACK) break;
    const following = rows[next]!.plain;
    const indent = following.length - following.trimStart().length;
    const piece = URL_CONTINUATION_RE.exec(following.slice(indent))?.[0];
    if (!piece || isHttpUrl(piece)) break;
    joined += piece;
    current = rows[next];
    end = indent + piece.length;
  }
  return findBareUrlSpans(joined)[0]?.url ?? url;
}

function bareSpans(rows: readonly ScreenRow[], row: number, width: number): LineLinkSpan[] {
  const current = rows[row]!;
  const spans: LineLinkSpan[] = [];
  for (const bare of findBareUrlSpans(current.plain)) {
    const col = visibleWidth(current.plain.slice(0, bare.index));
    if (current.osc8.some((span) => col >= span.start && col < span.end)) continue;
    const url = joinWrappedUrl(rows, row, bare.url, bare.index + bare.length, width);
    spans.push({ col, url, kind: "url" });
  }
  return spans;
}

function fileSpans(row: ScreenRow): LineLinkSpan[] {
  const spans: LineLinkSpan[] = [];
  for (const path of findPathSpans(row.plain)) {
    const col = visibleWidth(row.plain.slice(0, path.index));
    if (row.osc8.some((span) => col >= span.start && col < span.end)) continue;
    spans.push({ col, url: path.text, kind: "file" });
  }
  return spans;
}

/** An OSC 8 link wrapped onto this row repeats the previous row's last link: label it once. */
function continuesPreviousRow(rows: readonly ScreenRow[], row: number, span: Osc8Span): boolean {
  const previous = rows[row - 1]?.osc8.at(-1);
  if (!previous || previous.url !== span.url) return false;
  const current = rows[row]!;
  return span.start === current.plain.length - current.plain.trimStart().length;
}

function lineLinkSpans(rows: readonly ScreenRow[], row: number, width: number): LineLinkSpan[] {
  const osc8 = rows[row]!.osc8.filter((span) => !continuesPreviousRow(rows, row, span));
  const spans: LineLinkSpan[] = osc8.map((span) => ({
    col: span.start,
    url: span.url,
    kind: isHttpUrl(span.url) ? ("url" as const) : ("file" as const),
  }));
  const plain = [...bareSpans(rows, row, width), ...fileSpans(rows[row]!)];
  spans.push(...plain.filter((span) => !absorbPrintedTarget(span, osc8, spans)));
  spans.sort((left, right) => left.col - right.col);
  return spans;
}

/**
 * With `markdown.showLinkUrls`, Pi prints ` (target)` right after a clickable
 * link. That printed target is the same link, not a second one: drop it. For a
 * file link it is also the only spelling that keeps `:line`, so the clickable
 * span takes it over.
 */
function absorbPrintedTarget(
  span: LineLinkSpan,
  osc8: readonly Osc8Span[],
  spans: LineLinkSpan[],
): boolean {
  const link = osc8.find((candidate) => span.col === candidate.end + 2);
  if (!link) return false;
  if (span.kind === "file" && !isHttpUrl(link.url)) {
    const owner = spans.find((candidate) => candidate.col === link.start);
    if (owner) owner.printed = span.url;
  }
  return true;
}

/**
 * The full URL for a visible one: itself when known, else the first known URL
 * it is a prefix of (a truncated tool row), else what the screen shows.
 */
function resolveUrl(visible: string, knownUrls: readonly string[]): string {
  if (knownUrls.includes(visible) || visible.length < MIN_PREFIX_LENGTH) return visible;
  return knownUrls.find((known) => known.startsWith(visible)) ?? visible;
}

export type FindVisibleLinkTargetsOptions = {
  /** Full URLs from the session, used to complete truncated on-screen URLs. */
  knownUrls?: readonly string[];
  /** Terminal columns; a plain URL reaching this edge is treated as wrapped. */
  width?: number;
  /** Resolves an on-screen file reference to an existing file; without it, files get no hints. */
  resolveFile?: (reference: string) => FileLocation | undefined;
  /**
   * Markdown file link targets with a line (`src/a.ts:42`) from the session.
   * Pi 1.11+ renders them as `file://` links without the line; this restores it.
   */
  knownFileLinks?: readonly string[];
  maxTargets?: number;
};

function toTarget(
  span: LineLinkSpan,
  row: number,
  label: string,
  options: FindVisibleLinkTargetsOptions,
): VisibleLinkTarget | undefined {
  if (span.kind === "url") {
    return { row, col: span.col, url: resolveUrl(span.url, options.knownUrls ?? []), label };
  }
  const file = resolveFileSpan(span, options);
  return file ? { row, col: span.col, url: span.url, label, file } : undefined;
}

function samePath(left: string, right: string): boolean {
  const norm = (path: string) => {
    const slashed = path.replace(/\\/g, "/");
    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
  };
  return norm(left) === norm(right);
}

/**
 * A file span's location. A `file://` link Pi resolved from Markdown lost its
 * line: take it from the printed target, else from the latest session link to
 * the same file.
 */
function resolveFileSpan(
  span: LineLinkSpan,
  options: FindVisibleLinkTargetsOptions,
): FileLocation | undefined {
  const resolve = options.resolveFile;
  if (!resolve) return undefined;
  const printed = span.printed === undefined ? undefined : resolve(span.printed);
  if (printed?.line !== undefined) return printed;
  const file = resolve(span.url);
  if (!file || file.line !== undefined || !/^file:/i.test(span.url)) return file ?? printed;
  for (const href of [...(options.knownFileLinks ?? [])].reverse()) {
    const known = resolve(href);
    if (known?.line !== undefined && samePath(known.path, file.path)) return known;
  }
  return file;
}

function appendRowTargets(
  row: number,
  spans: readonly LineLinkSpan[],
  targets: VisibleLinkTarget[],
  maxTargets: number,
  options: FindVisibleLinkTargetsOptions,
): void {
  const seenColumns = new Set<number>();
  for (const span of spans) {
    const label = targets.length < maxTargets ? LINK_HINT_LABELS[targets.length] : undefined;
    if (label === undefined) return;
    const target = seenColumns.has(span.col) ? undefined : toTarget(span, row, label, options);
    if (!target) continue;
    seenColumns.add(span.col);
    targets.push(target);
  }
}

/** Visible http(s) links and existing local files on rendered screen rows, in reading order. */
export function findVisibleLinkTargets(
  lines: readonly string[],
  options: FindVisibleLinkTargetsOptions = {},
): VisibleLinkTarget[] {
  const maxTargets = Math.max(0, Math.floor(options.maxTargets ?? LINK_HINT_LABELS.length));
  const rows = lines.map(toScreenRow);
  const width = options.width ?? screenWidth(rows);
  const targets: VisibleLinkTarget[] = [];
  for (let row = 0; row < rows.length && targets.length < maxTargets; row++) {
    appendRowTargets(row, lineLinkSpans(rows, row, width), targets, maxTargets, options);
  }
  return targets;
}
