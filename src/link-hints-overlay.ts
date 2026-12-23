import {
  matchesKey,
  parseKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";

import { ANSI_RESET } from "./render.ts";

const ANSI_BOLD = "\x1b[1m";

const LABELS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

/** Label pool shared with EasyMotion: at most 52 hint targets at once. */
export const LINK_HINT_LABELS: readonly string[] = LABELS;

export type LinkHintsCallbacks = {
  onSelect: (url: string) => void;
  onClose: () => void;
};

type OverlayTheme = {
  bold: (text: string) => string;
  fg: (color: string, text: string) => string;
};

function styleForTheme(theme: EditorTheme): OverlayTheme {
  const candidate = theme as unknown as Partial<OverlayTheme>;
  return {
    bold: typeof candidate.bold === "function" ? candidate.bold.bind(candidate) : (text) => text,
    fg: typeof candidate.fg === "function" ? candidate.fg.bind(candidate) : (_c, text) => text,
  };
}

function fit(text: string, width: number): string {
  if (width <= 0) return "";
  const truncated = truncateToWidth(text, width, "");
  return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

/**
 * Single-cell label drawn over a visible transcript link in fullscreen mode.
 *
 * Styled like EasyMotion's prompt labels: the same configured ANSI
 * `easymotion.labelColor`, plus bold. pi's `EditorTheme` has no `fg`/`bold`,
 * so the label cannot be styled through the theme.
 */
export class InlineLinkHintLabelComponent implements Component {
  constructor(
    private readonly label: string,
    private readonly labelColor: string,
  ) {}

  render(width: number): string[] {
    if (width <= 0) return [""];
    return [fit(`${ANSI_BOLD}${this.labelColor}${this.label}${ANSI_RESET}`, width)];
  }

  invalidate(): void {
    // Rendered from the label and theme on every frame; nothing cached.
  }
}

/**
 * Labeled list of transcript links, shown from the transcript window's `f`
 * hint. Press a label (or move with j/k/arrows and Enter) to open the URL;
 * Esc or q closes without selecting. pi fixes focus on this overlay while
 * it is visible and restores the editor's focus when it hides.
 */
export class LinkHintsOverlayComponent implements Component {
  private selected = 0;
  private readonly urls: readonly string[];
  private readonly theme: OverlayTheme;
  private readonly callbacks: LinkHintsCallbacks;

  constructor(
    _tui: TUI,
    urls: readonly string[],
    theme: EditorTheme,
    callbacks: LinkHintsCallbacks,
  ) {
    this.urls = urls;
    this.theme = styleForTheme(theme);
    this.callbacks = callbacks;
  }

  private get shown(): readonly string[] {
    return this.urls.slice(0, LABELS.length);
  }

  render(width: number): string[] {
    const rows: string[] = [this.theme.bold("Links \u2014 press a label to open, Esc to close")];
    const bodyRows = 12;
    const start = Math.max(
      0,
      Math.min(this.selected - 2, Math.max(0, this.shown.length - bodyRows)),
    );
    for (let index = start; index < Math.min(this.shown.length, start + bodyRows); index++) {
      const marker = index === this.selected ? ">" : " ";
      const label = LABELS[index] ?? "?";
      const prefix = `${marker} [${label}] `;
      const url = this.shown[index] ?? "";
      rows.push(prefix + fit(url, Math.max(0, width - visibleWidth(prefix))));
    }
    const hidden = this.urls.length - this.shown.length;
    rows.push(hidden > 0 ? `\u2026and ${hidden} more links not shown` : "j/k move, Enter opens");
    return rows.map((line) => fit(line, width));
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || parseKey(data) === "q") {
      this.callbacks.onClose();
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      this.select(this.selected);
      return;
    }
    const key = parseKey(data);
    if (key === "down" || key === "j") {
      this.selected = Math.min(this.shown.length - 1, this.selected + 1);
      return;
    }
    if (key === "up" || key === "k") {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }
    if (key && key.length === 1) {
      const index = LABELS.indexOf(key);
      if (index >= 0 && index < this.shown.length) this.select(index);
    }
  }

  private select(index: number): void {
    const url = this.shown[index];
    if (url !== undefined) this.callbacks.onSelect(url);
  }

  invalidate(): void {
    // Rendered from current state on every frame; nothing cached.
  }
}
