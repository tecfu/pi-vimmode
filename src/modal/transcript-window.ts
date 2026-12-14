import type { ModalOptions, ModalState, ModalUpdate, EditorSnapshot } from "./types.ts";

import { clearPending, invalidate, keyMatches, keySequence, withEffects } from "./core.ts";

/**
 * Window switching, Vim-style: Ctrl-W is a builtin prefix namespace in both
 * windows of this two-window world. Ctrl-W Ctrl-W and Ctrl-W w toggle
 * between the prompt window editing the prompt buffer and the transcript
 * window, where keys address the chat output instead. The prompt component
 * keeps pi's focus either way; the active window only changes how the modal
 * engine routes keys, so the prompt buffer and cursor survive untouched.
 */

function isWindowToggleKey(data: string): boolean {
  return keyMatches(data, "ctrl+w") || keyMatches(data, "w");
}

function stripWindowState(state: ModalState): ModalState {
  const {
    activeWindow: _activeWindow,
    pendingWindowPrefix: _pending,
    pendingEasymotion: _e,
    ...rest
  } = state;
  return rest;
}

function toggleToPrompt(state: ModalState, snapshot: EditorSnapshot): ModalUpdate {
  return withEffects(stripWindowState(clearPending(state)), [
    { type: "restoreCursor", position: snapshot.cursor },
    { type: "invalidate" },
  ]);
}

/**
 * Enters the transcript window from any mode. Used by the editor's insert-mode
 * Ctrl-W deferral, where Vim keeps you in insert after `Ctrl-W w`; returning
 * therefore lands back in insert.
 */
export function enterTranscriptWindow(state: ModalState): ModalState {
  return { ...stripWindowState(clearPending(state)), activeWindow: "transcript" };
}

function toggleToTranscript(state: ModalState): ModalUpdate {
  const rest = stripWindowState(clearPending(state));
  return invalidate({ ...rest, activeWindow: "transcript" });
}

function canToggleFromPrompt(state: ModalState): boolean {
  return (
    state.mode === "normal" &&
    !state.pending &&
    !state.pendingRegister &&
    !state.pendingMacro &&
    !state.pendingMark
  );
}

/**
 * Prompt-window side of the Ctrl-W prefix. Returns an update when the key
 * starts or completes the prefix; undefined when the key is ordinary prompt
 * input and normal handling should proceed.
 */
export function handleWindowPrefixInput(
  state: ModalState,
  _snapshot: EditorSnapshot,
  _options: ModalOptions,
  data: string,
): ModalUpdate | undefined {
  if (state.pendingWindowPrefix) {
    return isWindowToggleKey(data) ? toggleToTranscript(state) : invalidate(clearPending(state));
  }
  if (canToggleFromPrompt(state) && keyMatches(data, "ctrl+w")) {
    return invalidate({ ...state, pendingWindowPrefix: true });
  }
  return undefined;
}

/**
 * Keys in the transcript window. `f` requests link hints for the chat
 * output; q, Esc, and Enter return to the prompt window; Ctrl-C/Ctrl-G
 * return and delegate. Everything else is a no-op for now — in fullscreen
 * pi-tui already consumes its own viewport keys (page up/down, Ctrl-Home/End)
 * before the editor sees them, and there is no public scroll API to map
 * j/k onto.
 */
export function handleTranscriptWindowInput(
  state: ModalState,
  snapshot: EditorSnapshot,
  _options: ModalOptions,
  data: string,
): ModalUpdate {
  if (state.pendingWindowPrefix) {
    return isWindowToggleKey(data)
      ? toggleToPrompt(state, snapshot)
      : invalidate(clearPending(state));
  }
  if (keyMatches(data, "ctrl+w")) {
    return invalidate({ ...state, pendingWindowPrefix: true });
  }
  if (keyMatches(data, "escape")) return toggleToPrompt(state, snapshot);
  if (keyMatches(data, "ctrl+c") || keyMatches(data, "ctrl+g")) {
    const prompt = stripWindowState(clearPending(state));
    return withEffects(prompt, [{ type: "delegate", input: data }, { type: "invalidate" }]);
  }
  const key = keySequence(data);
  if (key === "f") {
    return withEffects(state, [{ type: "showLinkHints" }, { type: "invalidate" }]);
  }
  if (key === "q" || keyMatches(data, "enter") || keyMatches(data, "return")) {
    return toggleToPrompt(state, snapshot);
  }
  return invalidate(state);
}
