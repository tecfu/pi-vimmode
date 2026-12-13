import { truncateToWidth } from "@earendil-works/pi-tui";

import type { Position, ResolvedVimUi, VimMode } from "../types.ts";

import { DEFAULT_VIM_UI } from "../config.ts";
import {
  visualBlockSelectionSummary,
  visualLineSelectionSummary,
  visualSelectionSummary,
  visualSelectionText,
} from "../visual-selection.ts";

export type ModalVisualStatusInput = {
  mode: VimMode;
  text: string;
  cursor: Position;
  visualAnchor?: Position;
  width: number;
  ui?: ResolvedVimUi;
};

export type ModalStatusInput = ModalVisualStatusInput & {
  pending?: string;
  recordingSlot?: string;
  queueActive?: boolean;
  /** Pending queued prompts, shown as `QUEUE n` while queue mode is on. */
  queueCount?: number;
  /** Set while the transcript window is active, shown as `CHAT` in the mode group. */
  window?: "transcript";
};

export type ModalStatus = {
  left: string;
  right: string;
};

type AnchoredVisualStatusInput = ModalVisualStatusInput & { visualAnchor: Position };

/** Shown in the status row while queue mode redirects submits to Pi's follow-up queue. */
export const QUEUE_MODE_STATUS_LABEL = "QUEUE";

function queueStatusLabel(count?: number): string {
  return count && count > 0 ? `${QUEUE_MODE_STATUS_LABEL} ${count}` : QUEUE_MODE_STATUS_LABEL;
}

/** Shown in the status row while keys address the chat output instead of the prompt. */
export const CHAT_WINDOW_STATUS_LABEL = "CHAT";

export function modalModeLabel(mode: VimMode, width: number, ui?: ResolvedVimUi): string {
  const full =
    ui?.mode.labels[mode] ??
    (mode === "visualLine" ? "V-LINE" : mode === "visualBlock" ? "V-BLOCK" : mode.toUpperCase());
  const narrow =
    ui?.mode.narrowLabels[mode] ??
    (mode === "visualLine"
      ? "VL"
      : mode === "visualBlock"
        ? "VB"
        : (mode[0]?.toUpperCase() ?? "?"));
  return width < full.length + 4 ? narrow : full;
}

function modeStatusParts(input: ModalStatusInput, ui: ResolvedVimUi): string[] {
  const parts: string[] = [];
  if (ui.mode.enabled) parts.push(modalModeLabel(input.mode, input.width, ui));
  if (input.recordingSlot) parts.push(`REC ${input.recordingSlot}`);
  if (input.queueActive) parts.push(queueStatusLabel(input.queueCount));
  if (input.window === "transcript") parts.push(CHAT_WINDOW_STATUS_LABEL);
  return parts;
}

function statusPartsForItem(
  item: ResolvedVimUi["status"]["items"][number],
  input: ModalStatusInput,
  ui: ResolvedVimUi,
): string[] {
  if (item === "mode") return modeStatusParts(input, ui);
  if (item === "pendingOperator" && input.pending) return [`${input.pending}…`];
  if (item === "selection" && ui.selection.enabled) {
    const selection = modalVisualStatus(input).trim();
    return selection ? [selection] : [];
  }
  if (item === "cursorPosition" && ui.cursorPosition.enabled)
    return [cursorPositionStatus(input.cursor, ui)];
  return [];
}

export function modalStatus(input: ModalStatusInput): ModalStatus {
  const ui = input.ui ?? DEFAULT_VIM_UI;
  if (!ui.status.enabled) return { left: "", right: "" };

  const parts = ui.status.items.flatMap((item) => statusPartsForItem(item, input, ui));
  if (input.recordingSlot && !ui.status.items.includes("mode"))
    parts.unshift(`REC ${input.recordingSlot}`);
  if (input.queueActive && !ui.status.items.includes("mode"))
    parts.unshift(queueStatusLabel(input.queueCount));
  if (input.window === "transcript" && !ui.status.items.includes("mode"))
    parts.unshift(CHAT_WINDOW_STATUS_LABEL);

  const status = parts.length > 0 ? ` ${parts.join(" ")} ` : "";
  return ui.status.position === "right" ? { left: "", right: status } : { left: status, right: "" };
}

function cursorPositionStatus(cursor: Position, ui: ResolvedVimUi): string {
  const line = cursor.line + ui.cursorPosition.base;
  const column = cursor.col + ui.cursorPosition.base;
  return ui.cursorPosition.format
    .replaceAll("{line}", String(line))
    .replaceAll("{column}", String(column));
}

export function modalVisualStatus(input: ModalVisualStatusInput): string {
  const ui = input.ui ?? DEFAULT_VIM_UI;
  if (!ui.selection.enabled) return "";
  if (!input.visualAnchor) return "";
  const anchored = { ...input, visualAnchor: input.visualAnchor, ui };
  if (input.mode === "visual") return characterVisualStatus(anchored);
  if (input.mode === "visualLine") return lineVisualStatus(anchored);
  if (input.mode === "visualBlock") return blockVisualStatus(anchored);
  return "";
}

function characterVisualStatus(input: AnchoredVisualStatusInput): string {
  const ui = input.ui ?? DEFAULT_VIM_UI;
  const summary = visualSelectionSummary(input.text, input.visualAnchor, input.cursor);
  if (input.width < 20) return ` ${summary.split(" ")[0]} `;
  const selected = visualSelectionText(
    input.text,
    input.visualAnchor,
    input.cursor,
    "char",
  ).replace(/\n/g, "↵");
  const preview =
    selected.length > 0 ? ` · ${truncateToWidth(selected, ui.selection.previewMaxChars, "…")}` : "";
  return ` ${summary}${preview} `;
}

function lineVisualStatus(input: AnchoredVisualStatusInput): string {
  const ui = input.ui ?? DEFAULT_VIM_UI;
  const summary = visualLineSelectionSummary(input.text, input.visualAnchor, input.cursor);
  if (input.width < 20) return ` ${summary.split(" ")[0]}L `;
  const selected = visualSelectionText(
    input.text,
    input.visualAnchor,
    input.cursor,
    "line",
  ).replace(/\n/g, "↵");
  const preview =
    selected.length > 0 ? ` · ${truncateToWidth(selected, ui.selection.previewMaxChars, "…")}` : "";
  return ` ${summary}${preview} `;
}

function blockVisualStatus(input: AnchoredVisualStatusInput): string {
  const ui = input.ui ?? DEFAULT_VIM_UI;
  const summary = visualBlockSelectionSummary(input.text, input.visualAnchor, input.cursor);
  if (input.width < 20) return ` ${summary.split(" ")[0]}B `;
  const selected = visualSelectionText(
    input.text,
    input.visualAnchor,
    input.cursor,
    "block",
  ).replace(/\n/g, "↵");
  const preview =
    selected.length > 0 ? ` · ${truncateToWidth(selected, ui.selection.previewMaxChars, "…")}` : "";
  return ` ${summary}${preview} `;
}
