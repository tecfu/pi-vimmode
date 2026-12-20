/**
 * Feature-detected access to Pi's fullscreen transcript selection.
 *
 * Pi's TuiAltScreen exposes `getActiveSelectionText()` at runtime, but the
 * method is not part of the public TUI interface in current Pi releases. Keep
 * the lookup in one optional adapter so a future Pi change degrades to
 * "no output selection" instead of breaking the editor.
 */
type TranscriptSelectionTui = {
  hasActiveSelection?: () => boolean;
  getActiveSelectionText?: () => string | undefined;
};

export function readTranscriptSelection(tui: unknown): string | undefined {
  const renderer = tui as TranscriptSelectionTui | null | undefined;
  if (!renderer) return undefined;
  try {
    if (typeof renderer.hasActiveSelection === "function" && !renderer.hasActiveSelection()) {
      return undefined;
    }
    if (typeof renderer.getActiveSelectionText !== "function") return undefined;
    const text = renderer.getActiveSelectionText();
    return typeof text === "string" && text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}
