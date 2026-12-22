import { getOsc8LinkAtColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { LINK_HINT_LABELS } from "./link-hints-overlay.ts";
import { findBareUrlSpans } from "./transcript-links.ts";

/**
 * In-place link hints for Pi's fullscreen transcript.
 *
 * Pi's TuiAltScreen exposes `getScreenLines()` and the primary scroll view at
 * runtime, but they are not part of the public TUI interface. Keep those
 * lookups in one feature-detected adapter so a future Pi change degrades to
 * the overlay list instead of breaking the editor.
 */

export type VisibleLinkTarget = {
  row: number;
  col: number;
  url: string;
  label: string;
};

type TranscriptScreenTui = {
  getScreenLines?: () => unknown;
  getPrimaryScrollView?: () => unknown;
};

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Last rendered transcript rows, or undefined when the renderer cannot provide them. */
export function readTranscriptScreenLines(tui: unknown): string[] | undefined {
  const renderer = tui as TranscriptScreenTui | null | undefined;
  if (!renderer || typeof renderer.getScreenLines !== "function") return undefined;
  let raw: unknown;
  try {
    raw = renderer.getScreenLines();
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw) || !raw.every((line): line is string => typeof line === "string")) {
    return undefined;
  }
  let lines = raw;
  if (typeof renderer.getPrimaryScrollView === "function") {
    try {
      const scrollView = renderer.getPrimaryScrollView() as
        | { viewportHeight?: unknown }
        | undefined;
      const height = scrollView?.viewportHeight;
      if (typeof height === "number" && Number.isFinite(height) && height >= 0) {
        lines = lines.slice(0, Math.max(0, Math.floor(height)));
      }
    } catch {
      // Keep the full screen lines when the viewport probe fails.
    }
  }
  return lines;
}

type Osc8Span = { start: number; end: number; url: string };

function findOsc8Spans(line: string, width: number): Osc8Span[] {
  const spans: Osc8Span[] = [];
  let start: number | undefined;
  let activeUrl: string | undefined;
  let currentColumn = 0;
  const flush = () => {
    if (start !== undefined && activeUrl !== undefined) {
      spans.push({ start, end: currentColumn, url: activeUrl });
    }
    start = undefined;
    activeUrl = undefined;
  };
  for (let column = 0; column < width; column++) {
    currentColumn = column;
    const raw = getOsc8LinkAtColumn(line, column);
    const url = raw !== undefined && isHttpUrl(raw) ? raw : undefined;
    if (url !== activeUrl) {
      flush();
      activeUrl = url;
      if (url !== undefined) start = column;
    }
  }
  currentColumn = width;
  flush();
  return spans;
}

function visibleColumnForIndex(plain: string, index: number): number {
  return visibleWidth(plain.slice(0, index));
}

export type FindVisibleLinkTargetsOptions = {
  /** When provided, only these URLs receive hints. */
  allowedUrls?: ReadonlySet<string>;
  maxTargets?: number;
};

function isAllowed(url: string, allowed: ReadonlySet<string> | undefined): boolean {
  return allowed === undefined || allowed.has(url);
}

type LineLinkSpan = { col: number; url: string };

function lineLinkSpans(line: string, allowed: ReadonlySet<string> | undefined): LineLinkSpan[] {
  const width = visibleWidth(line);
  if (width <= 0) return [];
  const osc8 = findOsc8Spans(line, width);
  const spans: LineLinkSpan[] = [];
  for (const span of osc8) {
    if (isAllowed(span.url, allowed)) spans.push({ col: span.start, url: span.url });
  }
  const plain = stripTerminalSequences(line);
  for (const bare of findBareUrlSpans(plain)) {
    if (!isAllowed(bare.url, allowed)) continue;
    const col = visibleColumnForIndex(plain, bare.index);
    if (osc8.some((span) => col >= span.start && col < span.end)) continue;
    spans.push({ col, url: bare.url });
  }
  spans.sort((left, right) => left.col - right.col);
  return spans;
}

function appendRowTargets(
  row: number,
  spans: readonly LineLinkSpan[],
  targets: VisibleLinkTarget[],
  maxTargets: number,
): void {
  const seenColumns = new Set<number>();
  for (const span of spans) {
    if (targets.length >= maxTargets) return;
    if (seenColumns.has(span.col)) continue;
    seenColumns.add(span.col);
    const label = LINK_HINT_LABELS[targets.length];
    if (label === undefined) return;
    targets.push({ row, col: span.col, url: span.url, label });
  }
}

/** Visible http(s) link cells on rendered transcript rows, in reading order. */
export function findVisibleLinkTargets(
  lines: readonly string[],
  options: FindVisibleLinkTargetsOptions = {},
): VisibleLinkTarget[] {
  const maxTargets = Math.max(0, Math.floor(options.maxTargets ?? LINK_HINT_LABELS.length));
  const allowed = options.allowedUrls;
  const targets: VisibleLinkTarget[] = [];
  for (let row = 0; row < lines.length && targets.length < maxTargets; row++) {
    const spans = lineLinkSpans(lines[row] ?? "", allowed);
    appendRowTargets(row, spans, targets, maxTargets);
  }
  return targets;
}
