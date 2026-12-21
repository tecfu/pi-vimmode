import type { Position, VimMode } from "./types.ts";

export type CustomActionSelectionMode = Extract<VimMode, "visual" | "visualLine" | "visualBlock">;

export type PromptCustomActionSelection = {
  source: "prompt";
  mode: CustomActionSelectionMode;
  kind: "char" | "line" | "block";
  text: string;
  lines: readonly string[];
  anchor: Position;
  active: Position;
  documentText: string;
};

export type TranscriptCustomActionSelection = {
  source: "transcript";
  text: string;
};

export type VimCustomActionSelection =
  | PromptCustomActionSelection
  | TranscriptCustomActionSelection;

export type VimCustomActionNotifyLevel = "info" | "warning" | "error";

export type VimCustomActionNotify =
  | string
  | {
      text: string;
      level?: VimCustomActionNotifyLevel;
    };

export type VimCustomActionHost = {
  notify(message: string, level?: VimCustomActionNotifyLevel): void;
  copy(text: string): void;
  pasteToPrompt(text: string): void;
  setPromptText(text: string): void;
  showPopup(title: string, text: string): void;
};

export type VimCustomActionResult = void | {
  replace?: string;
  notify?: VimCustomActionNotify;
  copy?: string;
  pasteToPrompt?: string;
  setPromptText?: string;
};

export type VimCustomActionContext = {
  selection?: VimCustomActionSelection;
  host: VimCustomActionHost;
};

export type VimCustomActionHandler = (
  context: VimCustomActionContext,
) => VimCustomActionResult | Promise<VimCustomActionResult>;

export type VimCustomActionRegistry = ReadonlyMap<string, VimCustomActionHandler>;
