import {
  copyToClipboard,
  CustomEditor,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type OverlayHandle,
  type TUI,
} from "@earendil-works/pi-tui";

import type {
  VimCustomActionHandler,
  VimCustomActionResult,
  VimCustomActionSelection,
  VimCustomActionHost,
  VimCustomActionNotify,
} from "./custom-actions.ts";
import type {
  AdapterCommand,
  EditorSnapshot,
  ModalEffect,
  ModalOptions,
  ModalState,
} from "./modal/types.ts";
import type { PromptQueueFacade } from "./prompt-queue.ts";
import type { ReadOnlyPopup } from "./read-only-popup.ts";
import type {
  CursorStyle,
  EditResult,
  Position,
  ResolvedVimEditorOptions,
  VimDiagnostics,
  VimMode,
  VimRegister,
} from "./types.ts";

import {
  normalizeBufferPosition,
  pasteRegister,
  pasteRegisterBefore,
  replaceVisualSelectionWithText,
} from "./buffer.ts";
import { readClipboardText } from "./clipboard.ts";
import { pendingDisplay } from "./commands.ts";
import {
  createVimConfigPlan,
  cursorStyleForMode,
  DEFAULT_VIM_OPTIONS,
  escapeAliasesForScope,
  keymapForOptions,
  withoutQueueModeBindings,
  promptTransformsForOptions,
  searchForOptions,
  uiForOptions,
  easymotionForOptions,
  type VimConfigPlan,
  type VimRuntimeConfiguration,
} from "./config.ts";
import { suggestExCommands } from "./ex.ts";
import {
  editInExternalEditor,
  loadExternalEditorCommand,
  loadFileEditorCommand,
  openFileInEditor,
  type EditInExternalEditorOptions,
  type ExternalEditorResult,
  type OpenFileInEditorOptions,
  type OpenFileResult,
} from "./external-editor.ts";
import { shouldUseDefaultApp } from "./file-handler.ts";
import { resolveFileReference, type FileLocation } from "./file-links.ts";
import {
  findVisibleLinkTargets,
  readTranscriptScreenLines,
  type VisibleLinkTarget,
} from "./inline-link-hints.ts";
import {
  canShowReadOnlyPopup,
  READ_ONLY_POPUP_MIN_WIDTH,
  ReadOnlyPopupOverlayComponent,
} from "./keybinding-discovery-overlay.ts";
import { InlineLinkHintLabelComponent, LinkHintsOverlayComponent } from "./link-hints-overlay.ts";
import { keyMatches, keySequence } from "./modal/core.ts";
import {
  canFastDelegateInsertInput,
  handleModalInput,
  modalPendingDisplay,
} from "./modal/engine.ts";
import { appendMessageHistory } from "./modal/inspect.ts";
import { applyRegisterWrite } from "./modal/registers.ts";
import { createModalState, resetTransientState } from "./modal/state.ts";
import { enterTranscriptWindow } from "./modal/transcript-window.ts";
import { modalStatus } from "./modal/view.ts";
import {
  PromptUndoTree,
  type PromptHistoryCommand,
  type PromptSnapshot,
} from "./prompt-undo-tree.ts";
import { QueueManagerOverlayComponent } from "./queue-manager-overlay.ts";
import { facadeQueueSource, type QueueManagerSource } from "./queue-manager-source.ts";
import {
  cursorShapeEscape,
  renderPromptEditor,
  renderVisualEditor,
  RESET_CURSOR_SHAPE,
  restyleCursorMarker,
} from "./render.ts";
import { extractLinksFromText, mergeLinkLists, openExternalLink } from "./transcript-links.ts";
import { readTranscriptSelection } from "./transcript-selection.ts";

const KEY = {
  left: "\x1b[D",
  right: "\x1b[C",
  up: "\x1b[A",
  down: "\x1b[B",
  lineStart: "\x01",
  lineEnd: "\x05",
  wordLeft: "\x1bb",
  wordRight: "\x1bf",
} as const satisfies Record<Exclude<AdapterCommand, PromptHistoryCommand>, string>;

function fitWidth(text: string, width: number): string {
  if (width <= 0) return "";
  const truncated = truncateToWidth(text, width, "");
  return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

function workbenchText(state: ModalState): string | undefined {
  return state.pendingSearch
    ? `${state.pendingSearch.direction === "backward" ? "?" : "/"}${state.pendingSearch.query}`
    : state.pendingEx?.preview
      ? state.pendingEx.preview.message
      : state.pendingEx
        ? `:${state.pendingEx.command}`
        : state.exMessage?.text;
}

const MAX_VISIBLE_SUGGESTIONS = 5;

function workbenchSuggestions(
  state: ModalState,
  options: ModalOptions,
): { items: { text: string; selected: boolean }[]; selectedIndex: number; total: number } {
  if (!state.pendingEx || state.pendingEx.preview) return { items: [], selectedIndex: 0, total: 0 };
  if (options.exCommand?.autocomplete === false) return { items: [], selectedIndex: 0, total: 0 };
  const command = state.pendingEx.command;
  if (!/^[A-Za-z&\s]*$/.test(command)) return { items: [], selectedIndex: 0, total: 0 };
  const suggestions = suggestExCommands(command, {
    lineCount: 1,
    cursorLine: 0,
    visualRange: state.pendingEx.visualRange,
    promptTransforms: promptTransformsForOptions(options),
  });
  const selectedIndex = state.pendingEx.selectedSuggestion ?? 0;
  const items = suggestions.map((text, index) => ({
    text,
    selected: index === selectedIndex,
  }));
  return { items, selectedIndex, total: suggestions.length };
}

type WorkbenchTheme = {
  selectList?: {
    selectedPrefix?: (t: string) => string;
    selectedText?: (t: string) => string;
    scrollInfo?: (t: string) => string;
  };
};

function renderSuggestion(
  item: { text: string; selected: boolean },
  width: number,
  theme?: WorkbenchTheme,
): string {
  if (!item.selected || !theme?.selectList) return fitWidth("  " + item.text, width);
  const prefix = theme.selectList.selectedPrefix?.("→ ") ?? "> ";
  const content = item.text.slice(0, Math.max(0, width - 2));
  return prefix + (theme.selectList.selectedText?.(content) ?? content);
}

function suggestionRows(
  suggestions: { text: string; selected: boolean }[],
  selectedIndex: number,
  total: number,
  width: number,
  theme?: WorkbenchTheme,
): string[] {
  if (suggestions.length === 0) return [];
  const visibleCount = Math.min(suggestions.length, MAX_VISIBLE_SUGGESTIONS);
  const scrollOffset = Math.max(
    0,
    Math.min(selectedIndex - visibleCount + 1, suggestions.length - visibleCount),
  );
  const rows = suggestions
    .slice(scrollOffset, scrollOffset + visibleCount)
    .map((item) => renderSuggestion(item, width, theme));
  const scrollInfo = `(${selectedIndex + 1}/${total})`;
  rows.push(theme?.selectList?.scrollInfo?.(scrollInfo) ?? fitWidth(scrollInfo, width));
  return rows;
}

function renderWorkbenchRows(
  state: ModalState,
  options: ModalOptions,
  width: number,
  reservedRows: number,
  theme?: WorkbenchTheme,
): string[] {
  if (width <= 0) return [];
  const text = workbenchText(state);
  const { items: suggestions, selectedIndex, total } = workbenchSuggestions(state, options);
  const baseRows = Math.max(text === undefined ? 0 : 1, reservedRows);
  if (baseRows === 0 && suggestions.length === 0) return [];
  const rows = Array.from({ length: baseRows }, () => fitWidth(text ?? "", width));
  rows.push(...suggestionRows(suggestions, selectedIndex, total, width, theme));
  return rows;
}

export function fitStatusBorder(
  left: string,
  right: string,
  width: number,
  border: (text: string) => string = (text) => text,
): string {
  if (width <= 0) return "";
  if (width <= 2) return border("─".repeat(width));

  let leftText = left;
  let rightText = right;
  const fixedWidth = 2;
  const minimumGap = 1;

  while (
    visibleWidth(rightText) > 0 &&
    fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width
  ) {
    rightText = truncateToWidth(rightText, Math.max(0, visibleWidth(rightText) - 1), "");
  }

  while (
    visibleWidth(leftText) > 1 &&
    fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width
  ) {
    leftText = truncateToWidth(leftText, Math.max(1, visibleWidth(leftText) - 1), "");
  }

  const gapWidth = Math.max(
    0,
    width - fixedWidth - visibleWidth(leftText) - visibleWidth(rightText),
  );
  return `${border("─")}${leftText}${border("─".repeat(gapWidth))}${rightText}${border("─")}`;
}

function clampToText(text: string, position: Position): Position {
  const lines = text.split("\n");
  const line = Math.max(0, Math.min(position.line, lines.length - 1));
  return { line, col: Math.max(0, Math.min(position.col, lines[line]!.length)) };
}

export type VimEditorOptions = {
  undoTree?: () => PromptUndoTree;
  onShutdown?: () => void;
  /** Reports a queue-mode change made from the keyboard, so every editor agrees. */
  onQueueModeChange?: (active: boolean) => void;
  /** Sends text queued during a running turn (Pi followUp delivery). */
  onQueueMessage?: (text: string) => void;
  /** Live view of the prompts queue mode holds, for the manager overlay. */
  queue?: PromptQueueFacade;
  /** The same queue plus the other sessions' queue files, when there is a store to read. */
  queueSource?: QueueManagerSource;
  /** URLs found in the chat transcript, for transcript-window link hints. */
  transcriptLinks?: () => readonly string[];
  /** Markdown file link targets with a line (`a.ts:42`) from the transcript. */
  transcriptFileLinks?: () => readonly string[];
  /** Built-in custom actions supplied by the extension lifecycle. */
  builtinCustomActions?: ReadonlyMap<string, VimCustomActionHandler>;
  /** Resolves Pi's configured external editor command at keypress time. */
  externalEditorCommand?: () => string;
  /** Working directory for the external editor; defaults to Pi's session cwd. */
  externalEditorCwd?: () => string | undefined;
  /** Runs the external editor; injected by tests. */
  externalEditorRun?: (options: EditInExternalEditorOptions) => Promise<ExternalEditorResult>;
  /** Resolves the editor for file link hints; undefined hands files to the OS. */
  fileEditorCommand?: () => string | undefined;
  /** Opens a file link in the editor; injected by tests. */
  fileEditorRun?: (options: OpenFileInEditorOptions) => Promise<OpenFileResult>;
};

export type ResetTerminalCursorStyleOptions = {
  restoreHardwareCursorVisibility?: boolean;
};

export class VimEditor extends CustomEditor {
  private modalState: ModalState;
  private configuration: VimRuntimeConfiguration;
  private readonly overlayTheme: EditorTheme;
  private readonly getUndoTree: () => PromptUndoTree;
  private insertUndoGroup?: object;
  private isRecordingPromptEdit = false;
  private hasInitializedPrompt = false;
  private readonly originalHardwareCursorVisible: boolean | undefined;
  private lastTerminalCursorStyle: CursorStyle | undefined;
  private helpOverlay: OverlayHandle | undefined;
  private queueOverlay: OverlayHandle | undefined;
  private inactivePlanCache:
    | { configuration: VimRuntimeConfiguration; plan: VimConfigPlan }
    | undefined;
  private agentBusy = false;
  private queueMode = false;
  private isMacroReplaying = false;
  private promptViewportOffset: number | undefined;
  private readonly onShutdown?: () => void;
  private readonly onQueueModeChange?: (active: boolean) => void;
  private readonly onQueueMessage?: (text: string) => void;
  private readonly queue?: PromptQueueFacade;
  private readonly queueSource?: QueueManagerSource;
  private readonly transcriptLinks?: () => readonly string[];
  private readonly transcriptFileLinks?: () => readonly string[];
  private readonly customActions?: ReadonlyMap<string, VimCustomActionHandler>;
  private readonly builtinCustomActions?: ReadonlyMap<string, VimCustomActionHandler>;
  private readonly externalEditorCommand?: () => string;
  private readonly externalEditorCwd?: () => string | undefined;
  private readonly externalEditorRun?: (
    options: EditInExternalEditorOptions,
  ) => Promise<ExternalEditorResult>;
  private externalEditorOpen = false;
  private readonly fileEditorCommand?: () => string | undefined;
  private readonly fileEditorRun?: (options: OpenFileInEditorOptions) => Promise<OpenFileResult>;
  private linkHintsOverlay: OverlayHandle | undefined;
  private inlineLinkHints:
    | { keyed: Map<string, VisibleLinkTarget>; handles: OverlayHandle[] }
    | undefined;
  /** Set when insert-mode Ctrl-W is held back, awaiting w/Ctrl-W or a fallback delete-word. */
  private pendingInsertWindowKey = false;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    private readonly hostKeybindings: KeybindingsManager,
    configuration?: VimRuntimeConfiguration,
    vimOptions?: VimEditorOptions,
  ) {
    super(tui, theme, hostKeybindings);
    const plan = configuration?.plan ?? createVimConfigPlan(DEFAULT_VIM_OPTIONS, []);
    this.configuration = {
      plan,
      diagnostics: { warnings: [...(configuration?.diagnostics.warnings ?? [])] },
    };
    const undoTree = new PromptUndoTree();
    this.getUndoTree = vimOptions?.undoTree ?? (() => undoTree);
    this.overlayTheme = theme;
    this.onShutdown = vimOptions?.onShutdown;
    this.onQueueModeChange = vimOptions?.onQueueModeChange;
    this.onQueueMessage = vimOptions?.onQueueMessage;
    this.queue = vimOptions?.queue;
    this.queueSource = vimOptions?.queueSource;
    this.transcriptLinks = vimOptions?.transcriptLinks;
    this.transcriptFileLinks = vimOptions?.transcriptFileLinks;
    this.customActions = configuration?.customActions;
    this.builtinCustomActions = vimOptions?.builtinCustomActions;
    this.externalEditorCommand = vimOptions?.externalEditorCommand;
    this.externalEditorCwd = vimOptions?.externalEditorCwd;
    this.externalEditorRun = vimOptions?.externalEditorRun;
    this.fileEditorCommand = vimOptions?.fileEditorCommand;
    this.fileEditorRun = vimOptions?.fileEditorRun;
    this.modalState = createModalState(this.options.startMode);
    this.originalHardwareCursorVisible = this.getHardwareCursorVisibility();
    this.applyTerminalCursorStyle(cursorStyleForMode(this.options, this.modalState.mode));
  }

  private get options(): ResolvedVimEditorOptions {
    return this.configuration.plan.options;
  }

  private get diagnostics(): VimDiagnostics {
    return this.configuration.diagnostics;
  }

  getVimMode(): VimMode {
    return this.modalState.mode;
  }

  getRegister() {
    return this.modalState.register;
  }

  getNamedRegister(slot: string) {
    return this.modalState.namedRegisters?.[slot.toLowerCase()];
  }

  getClipboardRegister(slot: "+" | "*") {
    return this.modalState.clipboardRegisters?.[slot];
  }

  getPendingOperator() {
    return pendingDisplay(this.modalState.pending) ?? modalPendingDisplay(this.modalState);
  }

  getMark(slot: string) {
    return this.modalState.marks?.[slot];
  }

  getCurrentCursorStyle(): CursorStyle {
    return cursorStyleForMode(this.options, this.modalState.mode);
  }

  reconfigure(plan: VimConfigPlan, diagnostics: VimDiagnostics): void {
    this.configuration = {
      plan,
      diagnostics: { warnings: [...diagnostics.warnings] },
    };
    const { recordingSlot: _recordingSlot, ...reset } = resetTransientState(
      this.modalState,
      this.modalState.mode,
    );
    if (this.modalState.blockInsert) reset.blockInsert = this.modalState.blockInsert;
    const currentCursor = this.getCursor();
    const text = this.getText();
    const cursor = clampToText(text, currentCursor);
    if (this.modalState.visualAnchor && this.modalState.mode.startsWith("visual")) {
      reset.visualAnchor = clampToText(text, this.modalState.visualAnchor);
    }
    if (reset.lastVisualSelection) {
      reset.lastVisualSelection = {
        ...reset.lastVisualSelection,
        anchor: clampToText(text, reset.lastVisualSelection.anchor),
        cursor: clampToText(text, reset.lastVisualSelection.cursor),
      };
    }
    this.modalState = reset;
    this.restoreCursor(cursor);
    this.hideInlineLinkHints();
    this.helpOverlay?.hide();
    this.helpOverlay = undefined;
    this.queueOverlay?.hide();
    this.queueOverlay = undefined;
    this.applyTerminalCursorStyle(this.getCurrentCursorStyle());
    this.invalidate();
    this.tui.requestRender();
  }

  updateDiagnostics(diagnostics: VimDiagnostics): void {
    this.configuration = {
      plan: this.configuration.plan,
      diagnostics: { warnings: [...diagnostics.warnings] },
    };
  }

  setAgentBusy(active: boolean): void {
    if (this.agentBusy === active) return;
    this.agentBusy = active;
    this.syncHardwareCursorVisibility(this.getCurrentCursorStyle());
  }

  setQueueMode(active: boolean): void {
    if (this.queueMode === active) return;
    this.queueMode = active;
    this.hideInlineLinkHints();
    this.queueOverlay?.hide();
    this.queueOverlay = undefined;
    this.invalidate();
    this.tui.requestRender();
  }

  getQueueMode(): boolean {
    return this.queueMode;
  }

  /** View of the prompts queue mode holds, for tests and the manager overlay. */
  getPromptQueue(): PromptQueueFacade | undefined {
    return this.queue;
  }

  /** Keyboard toggle: flip this editor, then let the extension sync every editor. */
  private toggleQueueModeFromKey(): void {
    const active = !this.queueMode;
    this.setQueueMode(active);
    this.onQueueModeChange?.(active);
  }

  override handleInput(data: string): void {
    if (this.handleInlineLinkHintInput(data)) return;
    if (this.handleInsertWindowKey(data)) return;
    const keymap = keymapForOptions(this.options);
    if (
      canFastDelegateInsertInput(this.modalState, data, {
        isAutocompleteOpen: this.isShowingAutocomplete(),
        isMacroReplaying: this.isMacroReplaying,
        escape: escapeAliasesForScope(keymap, "insert"),
      })
    ) {
      this.delegateDefaultInput(data);
      return;
    }

    const update = handleModalInput(
      this.modalState,
      this.snapshot(),
      this.activePlan(),
      data,
      this.diagnostics,
    );
    const wasInserting = this.modalState.mode === "insert";
    this.modalState = update.state;
    this.applyEffects(update.effects);
    if (wasInserting && this.modalState.mode !== "insert") this.insertUndoGroup = undefined;
  }

  override setText(text: string): void {
    if (!this.hasInitializedPrompt && !this.isRecordingPromptEdit) {
      // Pi calls setText when it copies the current draft into a new editor.
      this.hasInitializedPrompt = true;
      super.setText(text);
      this.syncedUndoTree();
      return;
    }
    this.insertUndoGroup = undefined;
    this.recordPromptEdit(() => super.setText(text));
  }

  override insertTextAtCursor(text: string): void {
    this.recordPromptEdit(() => super.insertTextAtCursor(text));
  }

  /**
   * Insert-mode `Ctrl-W` is ambiguous: pi binds it to delete-word-backward, and
   * Vim's window prefix is the same key. Arm the prefix and wait one key: `w` or
   * `Ctrl-W` switches windows, anything else applies delete-word-backward first
   * and then handles that key normally, so the pi binding still works.
   */
  private handleInsertWindowKey(data: string): boolean {
    // Only the prompt window defers Ctrl-W; the transcript window owns its own
    // prefix handling in the engine even while the underlying mode stays insert.
    if (this.modalState.mode !== "insert" || this.modalState.activeWindow) return false;
    const isCtrlW = keyMatches(data, "ctrl+w");
    if (this.pendingInsertWindowKey) {
      this.pendingInsertWindowKey = false;
      if (isCtrlW || keyMatches(data, "w")) {
        this.modalState = enterTranscriptWindow(this.modalState);
        this.invalidate();
        return true;
      }
      this.delegateDefaultInput("\x17");
      return false;
    }
    if (!isCtrlW || !this.canArmInsertWindowPrefix()) return false;
    this.pendingInsertWindowKey = true;
    this.invalidate();
    return true;
  }

  private canArmInsertWindowPrefix(): boolean {
    return (
      !this.isShowingAutocomplete() &&
      !this.isMacroReplaying &&
      !this.modalState.pendingInsertEscape &&
      !this.modalState.blockInsert
    );
  }

  private isExternalEditorKey(data: string): boolean {
    return this.hostKeybindings.matches(data, "app.editor.external") || keyMatches(data, "ctrl+g");
  }

  private shouldOpenExternalEditor(data: string): boolean {
    return !this.modalState.activeWindow && this.isExternalEditorKey(data);
  }

  private async openInExternalEditor(): Promise<void> {
    if (this.externalEditorOpen) return;
    this.externalEditorOpen = true;
    const content = this.getExpandedText();
    const cursor = this.getCursor();
    const cwd = this.externalEditorCwd?.();
    try {
      const command =
        this.externalEditorCommand?.() ??
        loadExternalEditorCommand({ cwd: cwd ?? process.cwd(), projectTrusted: false });
      this.tui.stop?.();
      const result = await (this.externalEditorRun ?? editInExternalEditor)({
        command,
        content,
        cursor,
        cwd,
      });
      if (result.status === "complete") {
        this.applyExternalEditorContent(result.content, result.cursor ?? cursor);
      } else {
        this.addRuntimeMessage({ kind: "error", text: result.message });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.addRuntimeMessage({
        kind: "error",
        text: `External editor failed: ${message}; prompt unchanged`,
      });
    } finally {
      this.externalEditorOpen = false;
      this.tui.start?.();
      this.tui.requestRender(true);
    }
  }

  private applyExternalEditorContent(content: string, cursor: Position): void {
    if (content === this.getText()) {
      this.restoreCursor(clampToText(content, cursor));
      this.invalidate();
      return;
    }
    this.recordPromptEdit(() => {
      super.setText(content);
      this.restoreCursor(clampToText(this.getText(), cursor));
    });
    this.invalidate();
  }

  override render(width: number): string[] {
    const reservedRows = Math.max(0, uiForOptions(this.options).workbench.reservedRows);
    const workbenchRows = renderWorkbenchRows(
      this.modalState,
      this.options,
      width,
      reservedRows,
      this.overlayTheme,
    );
    const terminalRows = workbenchRows.length
      ? Math.max(1, (this.terminalRows() ?? 24) - workbenchRows.length)
      : this.terminalRows();
    const lines = this.renderEditorLines(width, terminalRows, workbenchRows.length > 0);
    if (lines.length === 0 || width <= 0) return lines;

    const last = lines.length - 1;
    const status = modalStatus({
      mode: this.modalState.mode,
      text: this.getText(),
      cursor: this.getCursor(),
      visualAnchor: this.modalState.visualAnchor,
      width,
      pending: this.pendingInsertWindowKey
        ? "^W"
        : (pendingDisplay(this.modalState.pending) ?? modalPendingDisplay(this.modalState)),
      recordingSlot: this.modalState.recordingSlot,
      queueActive: this.queueMode,
      queueCount: this.queue?.size() ?? 0,
      ui: uiForOptions(this.options),
      window: this.modalState.activeWindow,
    });
    const statusLine = fitStatusBorder(status.left, status.right, width, this.borderColor);
    if (this.isShowingAutocomplete()) lines.push(statusLine);
    else lines[last] = statusLine;
    lines.push(...workbenchRows);
    return lines;
  }

  private snapshot(): EditorSnapshot {
    return {
      text: this.getText(),
      lines: this.getLines(),
      cursor: this.getCursor(),
      isAutocompleteOpen: this.isShowingAutocomplete(),
      terminalRows: this.terminalRows(),
      isMacroReplaying: this.isMacroReplaying,
      isRedoAvailable: this.syncedUndoTree().canRedo,
    };
  }

  private searchRenderInput() {
    const search = searchForOptions(this.options);
    if (!search.highlight) return undefined;
    const preview = this.modalState.pendingEx?.preview;
    if (preview) {
      return {
        query: "",
        ranges: preview.ranges,
        highlightCurrent: false,
        maxHighlights: search.maxHighlights,
      };
    }
    if (this.modalState.pendingSearch) {
      return {
        query: this.modalState.pendingSearch.query,
        highlightCurrent: false,
        maxHighlights: search.maxHighlights,
        highlightColor: search.highlightColor,
        currentHighlightColor: search.currentHighlightColor,
      };
    }
    if (!this.modalState.searchHighlight) return undefined;
    return {
      query: this.modalState.searchHighlight.query,
      current: this.modalState.searchHighlight.current,
      highlightCurrent: search.highlightCurrent,
      maxHighlights: search.maxHighlights,
      highlightColor: search.highlightColor,
      currentHighlightColor: search.currentHighlightColor,
    };
  }
  private easymotionRenderInput() {
    const easymotion = easymotionForOptions(this.options);
    if (!easymotion) return undefined;
    const pending = this.modalState.pendingEasymotion;
    if (pending?.kind !== "highlight") return undefined;
    return {
      targets: pending.targets.map((t) => ({
        line: t.line,
        character: t.character,
        label: t.label,
      })),
      labelColor: easymotion.labelColor,
    };
  }

  private renderEditorLines(
    width: number,
    terminalRows = this.terminalRows(),
    forcePromptRender = false,
  ): string[] {
    if (
      (this.modalState.mode === "visual" ||
        this.modalState.mode === "visualLine" ||
        this.modalState.mode === "visualBlock") &&
      this.modalState.visualAnchor
    ) {
      return renderVisualEditor({
        snapshot: {
          lines: this.getLines(),
          text: this.getText(),
          cursor: this.getCursor(),
        },
        visual: {
          mode: this.modalState.mode,
          anchor: this.modalState.visualAnchor,
        },
        cursorStyle: this.getCurrentCursorStyle(),
        viewport: {
          width,
          terminalRows,
          focused: this.focused,
          offset: this.promptViewportOffset,
          onOffset: (offset) => {
            this.promptViewportOffset = offset;
          },
        },
        search: this.searchRenderInput(),
        easymotion: this.easymotionRenderInput(),
        display: {
          borderColor: this.borderColor,
        },
      });
    }

    if (this.isShowingAutocomplete()) {
      return restyleCursorMarker(super.render(width), this.getCurrentCursorStyle());
    }

    if (
      this.searchRenderInput() ||
      this.modalState.pendingSearch ||
      this.modalState.pendingEx ||
      this.modalState.exMessage ||
      forcePromptRender ||
      this.promptViewportOffset !== undefined ||
      this.modalState.mode !== "insert"
    ) {
      return renderPromptEditor({
        snapshot: {
          lines: this.getLines(),
          text: this.getText(),
          cursor: this.getCursor(),
        },
        cursorStyle: this.getCurrentCursorStyle(),
        viewport: {
          width,
          terminalRows,
          focused: this.focused,
          offset: this.promptViewportOffset,
          onOffset: (offset) => {
            this.promptViewportOffset = offset;
          },
        },
        search: this.searchRenderInput(),
        easymotion: this.easymotionRenderInput(),
        display: {
          borderColor: this.borderColor,
        },
      });
    }

    return restyleCursorMarker(super.render(width), this.getCurrentCursorStyle());
  }

  private applyEffects(effects: ModalEffect[]): void {
    for (const effect of effects) this.applyEffect(effect);
  }

  private delegateDefaultInput(input: string): void {
    if (this.shouldOpenExternalEditor(input)) {
      void this.openInExternalEditor();
      return;
    }
    if (this.shouldQueueSubmit(input)) {
      this.submitQueuedMessage();
      return;
    }
    // Pi clears the buffer during submit, without calling setText. Record the
    // clear separately, or it replaces the last typed snapshot in the group.
    const submits = this.hostKeybindings.matches(input, "tui.input.submit");
    if (submits) this.insertUndoGroup = undefined;
    this.recordPromptEdit(
      () => super.handleInput(input),
      submits ? undefined : this.insertionGroup(),
    );
  }

  /** Enter while queue mode is active and the agent is streaming queues instead of steering. */
  private shouldQueueSubmit(input: string): boolean {
    return (
      this.queueMode &&
      this.agentBusy &&
      this.onQueueMessage !== undefined &&
      keyMatches(input, "enter")
    );
  }

  private submitQueuedMessage(): void {
    const text = this.getExpandedText().trim();
    if (!text) return;
    this.addToHistory(text);
    this.insertUndoGroup = undefined;
    this.recordPromptEdit(() => super.setText(""));
    this.onQueueMessage?.(text);
    this.invalidate();
    this.tui.requestRender();
  }

  private applyEffect(effect: ModalEffect): void {
    switch (effect.type) {
      case "delegate":
        this.delegateDefaultInput(effect.input);
        return;
      case "adapterCommand":
        this.applyAdapterCommand(effect.command);
        return;
      case "edit":
        this.applyEdit(effect.result);
        return;
      case "restoreCursor":
        this.restoreCursor(effect.position);
        return;
      case "playMacro":
        this.playMacro(effect.inputs);
        return;
      case "openReadOnlyPopup":
        this.openReadOnlyPopup(effect.popup);
        return;
      case "copyClipboard":
        this.copyClipboard(effect.text);
        return;
      case "readClipboard":
        this.readClipboardAndPaste(effect.register, effect.placement, effect.fallback);
        return;
      case "terminalCursor":
        this.applyTerminalCursorStyle(effect.style);
        return;
      case "invalidate":
        this.invalidate();
        return;
      case "openQueueManager":
        this.openQueueManager();
        return;
      case "showLinkHints":
        this.openLinkHints();
        return;
      case "toggleQueueMode":
        this.toggleQueueModeFromKey();
        return;
      case "invokeCustomAction":
        void this.invokeCustomAction(effect.actionId, effect.selection);
        return;
      case "openExternalEditor":
        void this.openInExternalEditor();
        return;
      case "shutdown":
        this.hideInlineLinkHints();
        this.onShutdown?.();
        return;
    }
  }

  private copyClipboard(text: string): void {
    void copyToClipboard(text).catch(() => {
      this.addRuntimeMessage({ kind: "error", text: "Clipboard copy failed" });
    });
  }

  private async invokeCustomAction(
    actionId: string,
    capturedSelection?: VimCustomActionSelection,
  ): Promise<void> {
    const handler = this.customActions?.get(actionId) ?? this.builtinCustomActions?.get(actionId);
    if (!handler) {
      this.notifyCustomAction(`custom action unavailable: ${actionId}`, "error");
      return;
    }
    const selection = capturedSelection ?? this.readTranscriptSelection();
    const host: VimCustomActionHost = {
      notify: (message, level) => this.notifyCustomAction(message, level),
      copy: (text) => this.copyClipboard(text),
      pasteToPrompt: (text) => this.pasteCustomPromptText(text),
      setPromptText: (text) => this.setCustomPromptText(text),
      showPopup: (title, text) => this.showCustomPopup(title, text),
    };
    let result: VimCustomActionResult;
    try {
      result = await handler({ selection, host });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.notifyCustomAction(`custom action failed: ${message}`, "error");
      return;
    }
    this.applyCustomActionResult(selection, result);
  }

  private readTranscriptSelection(): VimCustomActionSelection | undefined {
    const text = readTranscriptSelection(this.tui);
    return text === undefined ? undefined : { source: "transcript", text };
  }

  private showCustomPopup(title: string, text: string): void {
    const lines = text.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    if (lines.length === 0) lines.push("(no output)");
    this.openReadOnlyPopup({ title, lines, source: "definition", scrollOffset: 0 });
  }

  private notifyCustomAction(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.addRuntimeMessage({ kind: level === "error" ? "error" : "info", text: message });
    this.tui.requestRender();
  }

  private pasteCustomPromptText(text: string): void {
    if (text.length === 0) return;
    this.insertTextAtCursor(text);
    this.invalidate();
    this.tui.requestRender();
  }

  private setCustomPromptText(text: string): void {
    this.setText(text);
    this.invalidate();
    this.tui.requestRender();
  }

  private applyCustomActionResult(
    selection: VimCustomActionSelection | undefined,
    result: VimCustomActionResult,
  ): void {
    if (!result || typeof result !== "object") return;
    if (typeof result.replace === "string") {
      this.replaceCustomSelection(selection, result.replace);
    }
    if (typeof result.pasteToPrompt === "string") {
      this.pasteCustomPromptText(result.pasteToPrompt);
    }
    if (typeof result.setPromptText === "string") {
      this.setCustomPromptText(result.setPromptText);
    }
    if (typeof result.copy === "string") this.copyClipboard(result.copy);
    if (result.notify !== undefined) {
      const notice: VimCustomActionNotify = result.notify;
      if (typeof notice === "string") this.notifyCustomAction(notice);
      else if (notice && typeof notice.text === "string") {
        this.notifyCustomAction(notice.text, notice.level ?? "info");
      }
    }
  }

  private replaceCustomSelection(
    selection: VimCustomActionSelection | undefined,
    replacement: string,
  ): void {
    if (!selection || selection.source !== "prompt") {
      this.notifyCustomAction("custom action: no prompt selection to replace", "error");
      return;
    }
    if (this.getText() !== selection.documentText) {
      this.notifyCustomAction("custom action: prompt changed; replacement skipped", "error");
      return;
    }
    if (selection.kind === "block" && replacement.includes("\n")) {
      this.notifyCustomAction("custom action: block replacement must be single-line", "error");
      return;
    }
    const result = replaceVisualSelectionWithText(
      selection.documentText,
      selection.anchor,
      selection.active,
      selection.kind,
      replacement,
    );
    this.applyEdit(result);
    this.tui.requestRender();
  }

  private readClipboardAndPaste(
    slot: "+" | "*",
    placement: "after" | "before",
    fallback?: VimRegister,
  ): void {
    void readClipboardText()
      .then((text) => {
        const register: VimRegister = { type: "char", text };
        this.pasteClipboardRegister(slot, placement, register);
      })
      .catch(() => {
        if (fallback) {
          this.pasteClipboardRegister(slot, placement, fallback);
          return;
        }
        this.addRuntimeMessage({ kind: "error", text: "Clipboard paste failed" });
      });
  }

  private pasteClipboardRegister(
    slot: "+" | "*",
    placement: "after" | "before",
    register: VimRegister,
  ): void {
    const result =
      placement === "before"
        ? pasteRegisterBefore(this.getText(), this.getCursor(), register)
        : pasteRegister(this.getText(), this.getCursor(), register);
    this.modalState = {
      ...this.modalState,
      clipboardRegisters: { ...this.modalState.clipboardRegisters, [slot]: register },
    };
    this.applyEdit(result);
  }

  private addRuntimeMessage(message: { kind: "error" | "success" | "info"; text: string }): void {
    this.modalState = {
      ...this.modalState,
      exMessage: message,
      messageHistory: appendMessageHistory(this.modalState.messageHistory, message),
    };
    this.invalidate();
  }

  /**
   * Queue-mode keymap gating: `command.showQueue` (default `gq`) is compiled in
   * only while queue mode is on, so a queue-only prefix such as `sq` cannot
   * shadow the `s` operator when the mode is off. See withoutQueueModeBindings.
   */
  private activePlan(): VimConfigPlan {
    if (this.queueMode) return this.configuration.plan;
    const configuration = this.configuration;
    if (this.inactivePlanCache?.configuration === configuration) return this.inactivePlanCache.plan;
    const plan = withoutQueueModeBindings(configuration.plan);
    this.inactivePlanCache = { configuration, plan };
    return plan;
  }

  private reportLinkHints(text: string): void {
    this.modalState = { ...this.modalState, exMessage: { kind: "info", text } };
    this.invalidate();
  }

  private openLinkHints(): void {
    this.closeLinkHints();
    const urls = mergeLinkLists(
      this.transcriptLinks?.() ?? [],
      extractLinksFromText(this.getText()),
    );
    const inline = this.openInlineLinkHints(urls);
    if (inline === "shown") {
      this.invalidate();
      return;
    }
    if (inline === "none") {
      this.reportLinkHints("No links visible on screen");
      return;
    }
    if (urls.length === 0) {
      this.reportLinkHints("No links found in the transcript");
      return;
    }
    if (!canShowReadOnlyPopup(this.terminalColumns(), this.terminalRows())) {
      this.reportLinkHints("Link hints unavailable: terminal too small");
      return;
    }
    let handle: OverlayHandle | undefined;
    const component = new LinkHintsOverlayComponent(this.tui, urls, this.overlayTheme, {
      onSelect: (url) => {
        handle?.hide();
        if (this.linkHintsOverlay === handle) this.linkHintsOverlay = undefined;
        this.applyLinkSelection(url);
      },
      onClose: () => {
        handle?.hide();
        if (this.linkHintsOverlay === handle) this.linkHintsOverlay = undefined;
        this.tui.requestRender();
      },
    });
    handle = this.tui.showOverlay(component, {
      anchor: "center",
      width: "90%",
      minWidth: READ_ONLY_POPUP_MIN_WIDTH,
      maxHeight: "90%",
      margin: 2,
      visible: (width, height) => canShowReadOnlyPopup(width, height),
    });
    this.linkHintsOverlay = handle;
    this.invalidate();
  }

  private closeLinkHints(): void {
    this.linkHintsOverlay?.hide();
    this.linkHintsOverlay = undefined;
    this.hideInlineLinkHints();
  }

  private hideInlineLinkHints(): void {
    const active = this.inlineLinkHints;
    this.inlineLinkHints = undefined;
    if (!active) return;
    for (const handle of active.handles) handle.hide();
  }

  private handleInlineLinkHintInput(data: string): boolean {
    const active = this.inlineLinkHints;
    if (!active) return false;
    if (keyMatches(data, "escape")) {
      this.hideInlineLinkHints();
      this.tui.requestRender();
      return true;
    }
    if (keyMatches(data, "ctrl+c") || keyMatches(data, "ctrl+g")) {
      this.hideInlineLinkHints();
      this.tui.requestRender();
      return false;
    }
    const key = keySequence(data);
    if (key !== undefined && key.length === 1) {
      const target = active.keyed.get(key);
      if (target !== undefined) {
        this.hideInlineLinkHints();
        if (target.file) this.applyFileSelection(target.url, target.file);
        else this.applyLinkSelection(target.url);
        this.tui.requestRender();
        return true;
      }
    }
    return true;
  }

  /**
   * Draws labels over the links on screen. "unavailable" means the renderer
   * exposes no frame, so the caller falls back to the overlay list.
   */
  private openInlineLinkHints(urls: readonly string[]): "shown" | "none" | "unavailable" {
    const lines = readTranscriptScreenLines(this.tui);
    if (!lines) return "unavailable";
    const cwd = this.externalEditorCwd?.() ?? process.cwd();
    const targets = findVisibleLinkTargets(lines, {
      knownUrls: urls,
      knownFileLinks: this.transcriptFileLinks?.() ?? [],
      width: this.terminalColumns(),
      resolveFile: (reference) => resolveFileReference(reference, { cwd }),
    });
    if (targets.length === 0) return "none";
    const handles: OverlayHandle[] = [];
    const keyed = new Map<string, VisibleLinkTarget>();
    for (const target of targets) {
      keyed.set(target.label, target);
      const handle = this.tui.showOverlay(
        new InlineLinkHintLabelComponent(
          target.label,
          easymotionForOptions(this.options).labelColor,
        ),
        {
          row: target.row,
          col: target.col,
          width: 1,
          maxHeight: 1,
          nonCapturing: true,
          visible: (width, height) => target.row < height && target.col < width,
        },
      );
      handles.push(handle);
    }
    this.inlineLinkHints = { keyed, handles };
    return "shown";
  }

  private applyLinkSelection(url: string): void {
    const written = applyRegisterWrite(this.modalState, { type: "char", text: url });
    const { activeWindow: _window, pendingWindowPrefix: _prefix, ...promptState } = written.state;
    this.modalState = promptState;
    this.copyClipboard(url);
    openExternalLink(url);
    this.invalidate();
  }

  /** Yanks the reference as shown, returns to the prompt window, and opens the file. */
  private applyFileSelection(reference: string, location: FileLocation): void {
    const written = applyRegisterWrite(this.modalState, { type: "char", text: reference });
    const { activeWindow: _window, pendingWindowPrefix: _prefix, ...promptState } = written.state;
    this.modalState = promptState;
    this.copyClipboard(reference);
    this.invalidate();
    void this.openFileLink(location);
  }

  private async openFileLink(location: FileLocation): Promise<void> {
    if (this.externalEditorOpen) return;
    if (shouldUseDefaultApp(location.path)) {
      openExternalLink(location.path);
      return;
    }
    const cwd = this.externalEditorCwd?.();
    const command = this.fileEditorCommand
      ? this.fileEditorCommand()
      : loadFileEditorCommand({ cwd: cwd ?? process.cwd(), projectTrusted: false });
    if (command === undefined) {
      openExternalLink(location.path);
      return;
    }
    this.externalEditorOpen = true;
    try {
      this.tui.stop?.();
      const result = await (this.fileEditorRun ?? openFileInEditor)({ command, location, cwd });
      if (result.status === "failed")
        this.addRuntimeMessage({ kind: "error", text: result.message });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.addRuntimeMessage({ kind: "error", text: `Editor failed: ${message}` });
    } finally {
      this.externalEditorOpen = false;
      this.tui.start?.();
      this.tui.requestRender(true);
    }
  }

  private openQueueManager(): void {
    this.hideInlineLinkHints();
    this.queueOverlay?.hide();
    this.queueOverlay = undefined;
    const queue = this.queue;
    const termWidth = this.terminalColumns();
    const termHeight = this.terminalRows();
    if (!queue || !canShowReadOnlyPopup(termWidth, termHeight)) {
      const { helpPopup: _helpPopup, ...state } = this.modalState;
      this.modalState = {
        ...state,
        exMessage: {
          kind: "info",
          text: queue
            ? "Queue manager unavailable: terminal too small"
            : "Queue manager unavailable",
        },
      };
      this.invalidate();
      return;
    }

    let handle: OverlayHandle | undefined;
    const component = new QueueManagerOverlayComponent(
      this.tui,
      this.queueSource ?? facadeQueueSource(queue),
      this.overlayTheme,
      () => {
        handle?.hide();
        if (this.queueOverlay === handle) this.queueOverlay = undefined;
        this.tui.requestRender();
      },
    );
    handle = this.tui.showOverlay(component, {
      anchor: "center",
      width: "90%",
      minWidth: READ_ONLY_POPUP_MIN_WIDTH,
      maxHeight: "90%",
      margin: 2,
      visible: (width, height) => canShowReadOnlyPopup(width, height),
    });
    this.queueOverlay = handle;
    this.invalidate();
  }

  private openReadOnlyPopup(popup: ReadOnlyPopup): void {
    this.hideInlineLinkHints();
    this.helpOverlay?.hide();
    const termWidth = this.terminalColumns();
    const termHeight = this.terminalRows();
    const { helpPopup: _helpPopup, ...state } = this.modalState;
    if (!canShowReadOnlyPopup(termWidth, termHeight)) {
      this.helpOverlay = undefined;
      this.modalState = {
        ...state,
        exMessage: { kind: "info", text: "Read-only popup unavailable: terminal too small" },
      };
      this.invalidate();
      return;
    }

    let handle: OverlayHandle | undefined;
    const component = new ReadOnlyPopupOverlayComponent(this.tui, popup, this.overlayTheme, () => {
      handle?.hide();
      if (this.helpOverlay === handle) this.helpOverlay = undefined;
      this.tui.requestRender();
    });
    handle = this.tui.showOverlay(component, {
      anchor: "center",
      width: "90%",
      minWidth: READ_ONLY_POPUP_MIN_WIDTH,
      maxHeight: "90%",
      margin: 2,
      visible: (termWidth, termHeight) => canShowReadOnlyPopup(termWidth, termHeight),
    });
    this.helpOverlay = handle;
    this.modalState = state;
    this.invalidate();
  }

  private applyAdapterCommand(command: AdapterCommand): void {
    switch (command) {
      case "undo":
      case "redo":
      case "undoEarlier":
      case "undoLater": {
        const snapshot = this.syncedUndoTree().navigate(command);
        if (snapshot) {
          super.setText(snapshot.text);
          this.restoreCursor(snapshot.cursor);
        }
        this.invalidate();
        return;
      }
      default:
        super.handleInput(KEY[command]);
    }
  }

  private promptSnapshot(): PromptSnapshot {
    // Pi's large-paste placeholders are backed by editor-local data that setText clears.
    return { text: this.getExpandedText(), cursor: this.getCursor() };
  }

  private syncedUndoTree(): PromptUndoTree {
    const tree = this.getUndoTree();
    tree.sync(this.promptSnapshot());
    return tree;
  }

  private insertionGroup(): object | undefined {
    if (this.modalState.mode !== "insert") return undefined;
    return (this.insertUndoGroup ??= {});
  }

  private recordPromptEdit(edit: () => void, group?: object): void {
    if (this.isRecordingPromptEdit) {
      edit();
      return;
    }
    const tree = this.getUndoTree();
    const before = this.promptSnapshot();
    this.hasInitializedPrompt = true;
    this.isRecordingPromptEdit = true;
    try {
      edit();
    } finally {
      this.isRecordingPromptEdit = false;
      tree.record(before, this.promptSnapshot(), group);
    }
  }

  private playMacro(inputs: readonly string[]): void {
    if (this.isMacroReplaying) return;
    this.isMacroReplaying = true;
    try {
      for (const input of inputs) this.handleInput(input);
    } finally {
      this.isMacroReplaying = false;
    }
  }

  private applyEdit(result: EditResult): void {
    if (!result.changed) {
      this.restoreCursor(result.cursor);
      this.invalidate();
      return;
    }

    this.recordPromptEdit(() => {
      super.setText(result.text);
      this.restoreCursor(result.cursor);
    }, this.insertionGroup());
    this.invalidate();
  }

  private restoreCursor(position: Position): void {
    const target = normalizeBufferPosition(this.getText(), position);
    const current = this.getCursor();

    if (current.line > target.line) {
      super.handleInput(KEY.lineStart);
      while (this.getCursor().line > target.line) super.handleInput(KEY.up);
    } else if (current.line < target.line) {
      super.handleInput(KEY.lineStart);
      while (this.getCursor().line < target.line) super.handleInput(KEY.down);
    }

    const lineLength = this.getLines()[target.line]?.length ?? 0;
    const fromStart = target.col;
    const fromEnd = lineLength - target.col;
    const [boundaryKey, movementKey, distance] =
      fromStart <= fromEnd
        ? [KEY.lineStart, KEY.right, fromStart]
        : [KEY.lineEnd, KEY.left, fromEnd];
    super.handleInput(boundaryKey);
    for (let index = 0; index < distance; index++) super.handleInput(movementKey);
  }

  private terminalRows(): number | undefined {
    const rows = (this.tui as unknown as { terminal?: { rows?: unknown } }).terminal?.rows;
    return typeof rows === "number" ? rows : undefined;
  }

  private terminalColumns(): number | undefined {
    const columns = (this.tui as unknown as { terminal?: { columns?: unknown } }).terminal?.columns;
    return typeof columns === "number" ? columns : undefined;
  }

  private terminalWrite(data: string): void {
    const write = (this.tui as unknown as { terminal?: { write?: unknown } }).terminal?.write;
    if (typeof write === "function") {
      write.call((this.tui as unknown as { terminal?: unknown }).terminal, data);
    }
  }

  private getHardwareCursorVisibility(): boolean | undefined {
    const getShowHardwareCursor = (this.tui as unknown as { getShowHardwareCursor?: unknown })
      .getShowHardwareCursor;
    if (typeof getShowHardwareCursor !== "function") return undefined;
    return getShowHardwareCursor.call(this.tui) as boolean;
  }

  private setHardwareCursorVisibility(visible: boolean): void {
    const setShowHardwareCursor = (this.tui as unknown as { setShowHardwareCursor?: unknown })
      .setShowHardwareCursor;
    if (typeof setShowHardwareCursor !== "function") return;
    if (this.getHardwareCursorVisibility() === visible) return;
    setShowHardwareCursor.call(this.tui, visible);
  }

  private syncHardwareCursorVisibility(style: CursorStyle): void {
    if (this.agentBusy) {
      this.setHardwareCursorVisibility(style === "bar");
      return;
    }
    this.setHardwareCursorVisibility(
      style === "bar" || this.originalHardwareCursorVisible === true,
    );
  }

  private applyTerminalCursorStyle(style: CursorStyle): void {
    this.syncHardwareCursorVisibility(style);
    if (style === this.lastTerminalCursorStyle) return;
    this.lastTerminalCursorStyle = style;
    this.terminalWrite(cursorShapeEscape(style));
  }

  resetTerminalCursorStyle({
    restoreHardwareCursorVisibility = true,
  }: ResetTerminalCursorStyleOptions = {}): void {
    this.hideInlineLinkHints();
    this.lastTerminalCursorStyle = undefined;
    if (restoreHardwareCursorVisibility && this.originalHardwareCursorVisible !== undefined) {
      this.setHardwareCursorVisibility(this.originalHardwareCursorVisible);
    }
    this.terminalWrite(RESET_CURSOR_SHAPE);
  }
}
