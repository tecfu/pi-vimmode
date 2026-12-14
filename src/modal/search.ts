import type { VimOperatorAction } from "../types.ts";
import type {
  EditorSnapshot,
  ModalEffect,
  ModalOptions,
  ModalState,
  ModalUpdate,
  PendingSearchTarget,
  SearchHistoryEntry,
} from "./types.ts";

import {
  compileRegexSearchMatcher,
  deleteSearchMatchRange,
  findSearchMatchWithMatcher,
  wordUnderCursor,
  yankSearchMatchRange,
} from "../buffer.ts";
import { searchForOptions } from "../config.ts";
import {
  clearCommandPending,
  clearPending,
  clearSearchHighlight,
  editState,
  invalidate,
  keyMatches,
  keySequence,
  modeUpdate,
  resetAndDelegate,
  withEffects,
  withRuntimeMessage,
  withSearchHighlight,
  yankUpdate,
} from "./core.ts";
import { clearRegisterTarget } from "./registers.ts";

export function pendingSearchDisplay(target: PendingSearchTarget | undefined): string | undefined {
  if (!target) return undefined;
  return `${target.direction === "backward" ? "?" : "/"}${target.query}`;
}

export function searchHistoryEntryKey(entry: { query: string; matcherMode: string }): string {
  return `${entry.matcherMode}:${entry.query}`;
}

function oppositeSearchDirection(direction: "forward" | "backward"): "forward" | "backward" {
  return direction === "forward" ? "backward" : "forward";
}

export function startSearchUpdate(
  state: ModalState,
  direction: "forward" | "backward" = "forward",
  operator?: VimOperatorAction,
): ModalUpdate {
  return invalidate({
    ...clearPending(clearRegisterTarget(state)),
    pendingSearch: { query: "", direction, operator },
  });
}

const SEARCH_HISTORY_LIMIT = 50;

type ResolvedSearchQuery = {
  query: string;
  matcherMode: "literal" | "regex";
  matcher: { mode: "literal"; query: string } | { mode: "regex"; query: string; regex: RegExp };
};

function resolveSearchQuery(
  rawQuery: string,
  previous: ModalState["lastSearch"],
): { ok: true; value?: ResolvedSearchQuery } | { ok: false; message: string } {
  if (rawQuery.length === 0) {
    if (!previous) return { ok: true };
    const matcherMode = previous.matcherMode ?? "literal";
    if (matcherMode === "regex") {
      const compiled = compileRegexSearchMatcher(previous.query);
      return compiled.ok
        ? { ok: true, value: { query: previous.query, matcherMode, matcher: compiled.matcher } }
        : compiled;
    }
    return {
      ok: true,
      value: {
        query: previous.query,
        matcherMode,
        matcher: { mode: "literal", query: previous.query },
      },
    };
  }

  if (rawQuery.startsWith("\\r")) {
    const query = rawQuery.slice(2);
    if (query.length === 0) return { ok: true };
    const compiled = compileRegexSearchMatcher(query);
    return compiled.ok
      ? { ok: true, value: { query, matcherMode: "regex", matcher: compiled.matcher } }
      : compiled;
  }

  return {
    ok: true,
    value: {
      query: rawQuery,
      matcherMode: "literal",
      matcher: { mode: "literal", query: rawQuery },
    },
  };
}

function addSearchHistory(
  history: readonly SearchHistoryEntry[] | undefined,
  entry: SearchHistoryEntry,
): SearchHistoryEntry[] {
  const current = history ?? [];
  const deduped = current.filter(
    (item) => item.query !== entry.query || item.matcherMode !== entry.matcherMode,
  );
  return [...deduped, entry].slice(-SEARCH_HISTORY_LIMIT);
}

function completeResolvedSearch(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  query: string,
  matcherMode: "literal" | "regex",
  matcher: { mode: "literal"; query: string } | { mode: "regex"; query: string; regex: RegExp },
  direction: "forward" | "backward",
  cursor: EditorSnapshot["cursor"] = snapshot.cursor,
  inclusive = false,
): ModalUpdate {
  const baseState = clearPending(state);
  const target = findSearchMatchWithMatcher(snapshot.text, cursor, matcher, direction, {
    inclusive,
  });
  if (!target) return invalidate(baseState);
  const searchState = { query, direction, matcherMode };
  const searchHistory = addSearchHistory(state.searchHistory, { query, matcherMode });
  const searchedState = { ...baseState, lastSearch: searchState, searchHistory };
  return withEffects(withSearchHighlight(searchedState, options, query, target.position), [
    { type: "restoreCursor", position: target.position },
    { type: "invalidate" },
  ]);
}

export function searchWordUnderCursor(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  direction: "forward" | "backward",
): ModalUpdate {
  const word = wordUnderCursor(snapshot.text, snapshot.cursor);
  if (!word) return invalidate(clearCommandPending(state));
  return completeResolvedSearch(
    state,
    snapshot,
    options,
    word,
    "literal",
    { mode: "literal", query: word },
    direction,
  );
}

function completeSearch(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  search: PendingSearchTarget,
  cursor: EditorSnapshot["cursor"] = snapshot.cursor,
  inclusive = false,
): ModalUpdate {
  const resolved = resolveSearchQuery(search.query, state.lastSearch);
  const baseState = clearPending(state);
  if (!resolved.ok)
    return invalidate(withRuntimeMessage(baseState, { kind: "error", text: resolved.message }));
  if (!resolved.value) return invalidate(baseState);

  const target = findSearchMatchWithMatcher(
    snapshot.text,
    cursor,
    resolved.value.matcher,
    search.direction,
    { inclusive },
  );
  if (!target) return invalidate(baseState);

  const searchState = {
    query: resolved.value.query,
    direction: search.direction,
    matcherMode: resolved.value.matcherMode,
  };
  const searchHistory = addSearchHistory(state.searchHistory, {
    query: resolved.value.query,
    matcherMode: resolved.value.matcherMode,
  });
  const searchedState = { ...baseState, lastSearch: searchState, searchHistory };
  if (search.operator) {
    if (search.operator === "yank") {
      const register = yankSearchMatchRange(snapshot.text, snapshot.cursor, target);
      return yankUpdate(
        withSearchHighlight(searchedState, options, resolved.value.query, target.position),
        register,
      );
    }

    const result = deleteSearchMatchRange(snapshot.text, snapshot.cursor, target);
    const edited = clearSearchHighlight(editState(searchedState, result));
    const effects: ModalEffect[] = [{ type: "edit", result }];
    if (search.operator === "change") return modeUpdate(edited, "insert", options, effects);
    return withEffects(edited, effects);
  }

  return completeResolvedSearch(
    state,
    snapshot,
    options,
    resolved.value.query,
    resolved.value.matcherMode,
    resolved.value.matcher,
    search.direction,
    cursor,
    inclusive,
  );
}

export function repeatSearch(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  reverse: boolean,
): ModalUpdate {
  if (!state.lastSearch) return invalidate(clearCommandPending(state));
  const direction = reverse
    ? oppositeSearchDirection(state.lastSearch.direction)
    : state.lastSearch.direction;
  const resolved = resolveSearchQuery(
    state.lastSearch.matcherMode === "regex"
      ? `\\r${state.lastSearch.query}`
      : state.lastSearch.query,
    state.lastSearch,
  );
  if (!resolved.ok || !resolved.value) return invalidate(clearCommandPending(state));
  const target = findSearchMatchWithMatcher(
    snapshot.text,
    snapshot.cursor,
    resolved.value.matcher,
    direction,
  );
  if (!target) return invalidate(clearCommandPending(state));
  return withEffects(
    withSearchHighlight(
      clearCommandPending(state),
      options,
      state.lastSearch.query,
      target.position,
    ),
    [{ type: "restoreCursor", position: target.position }, { type: "invalidate" }],
  );
}

export function jumpToSearchEdgeMatch(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  edge: "first" | "last",
): ModalUpdate {
  if (!state.lastSearch) return invalidate(clearCommandPending(state));
  const resolved = resolveSearchQuery(
    state.lastSearch.matcherMode === "regex"
      ? `\\r${state.lastSearch.query}`
      : state.lastSearch.query,
    state.lastSearch,
  );
  if (!resolved.ok || !resolved.value) return invalidate(clearCommandPending(state));
  const lastLine = Math.max(0, snapshot.lines.length - 1);
  const edgeCursor =
    edge === "first"
      ? { line: 0, col: 0 }
      : { line: lastLine, col: snapshot.lines[lastLine]?.length ?? 0 };
  const target = findSearchMatchWithMatcher(
    snapshot.text,
    edgeCursor,
    resolved.value.matcher,
    edge === "first" ? "forward" : "backward",
    { inclusive: true },
  );
  if (!target) return invalidate(clearCommandPending(state));
  return withEffects(
    withSearchHighlight(
      clearCommandPending(state),
      options,
      state.lastSearch.query,
      target.position,
    ),
    [{ type: "restoreCursor", position: target.position }, { type: "invalidate" }],
  );
}

function historyText(entry: SearchHistoryEntry): string {
  return entry.matcherMode === "regex" ? `\\r${entry.query}` : entry.query;
}

function navigateSearchHistory(
  state: ModalState,
  search: PendingSearchTarget,
  direction: "previous" | "next",
): ModalState {
  const history = state.searchHistory ?? [];
  if (history.length === 0) return state;
  const draft = search.historyDraft ?? search.query;
  const currentIndex = search.historyIndex;
  const nextIndex =
    direction === "previous"
      ? Math.max(0, currentIndex === undefined ? history.length - 1 : currentIndex - 1)
      : currentIndex === undefined
        ? undefined
        : currentIndex + 1;
  if (nextIndex === undefined) return state;
  if (nextIndex >= history.length) {
    return {
      ...state,
      pendingSearch: { ...search, query: draft, historyIndex: undefined, historyDraft: undefined },
    };
  }
  const entry = history[nextIndex];
  if (!entry) return state;
  return {
    ...state,
    pendingSearch: {
      ...search,
      query: historyText(entry),
      historyIndex: nextIndex,
      historyDraft: draft,
    },
  };
}

function completePendingSearchByKey(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  data: string,
  search: PendingSearchTarget,
): ModalUpdate | undefined {
  // Enter always completes in the pending search's direction from the
  // cursor (Vim semantics); the configured first/last keys are explicit
  // edge jumps and must not replace it. Checking Enter first also keeps a
  // legacy firstMatchKey of "enter" from hijacking completion.
  if (keyMatches(data, "enter") || keyMatches(data, "return")) {
    return completeSearch(state, snapshot, options, search);
  }
  const searchOptions = searchForOptions(options);
  if (keyMatches(data, searchOptions.firstMatchKey)) {
    return completeSearch(
      state,
      snapshot,
      options,
      { ...search, direction: "forward" },
      { line: 0, col: 0 },
      true,
    );
  }
  if (keyMatches(data, searchOptions.lastMatchKey)) {
    const lastLine = Math.max(0, snapshot.lines.length - 1);
    return completeSearch(
      state,
      snapshot,
      options,
      { ...search, direction: "backward" },
      { line: lastLine, col: snapshot.lines[lastLine]?.length ?? 0 },
      true,
    );
  }
  return undefined;
}

export function handlePendingSearchInput(
  state: ModalState,
  snapshot: EditorSnapshot,
  options: ModalOptions,
  data: string,
): ModalUpdate {
  const search = state.pendingSearch;
  if (!search) return invalidate(state);
  if (keyMatches(data, "escape")) {
    const cleared = clearPending(state);
    return invalidate(
      searchForOptions(options).clearOnCancel ? clearSearchHighlight(cleared) : cleared,
    );
  }
  if (keyMatches(data, "ctrl+c") || keyMatches(data, "ctrl+g"))
    return resetAndDelegate(state, options, data);
  const completion = completePendingSearchByKey(state, snapshot, options, data, search);
  if (completion) return completion;
  if (keyMatches(data, "backspace")) {
    if (search.query.length === 0) return invalidate(state);
    return invalidate({
      ...state,
      pendingSearch: {
        ...search,
        query: search.query.slice(0, -1),
        historyIndex: undefined,
        historyDraft: undefined,
      },
    });
  }
  if (keyMatches(data, "up")) return invalidate(navigateSearchHistory(state, search, "previous"));
  if (keyMatches(data, "down")) return invalidate(navigateSearchHistory(state, search, "next"));

  const key = keySequence(data);
  if (!key || key.length !== 1) return invalidate(state);
  return invalidate({
    ...state,
    pendingSearch: {
      ...search,
      query: search.query + key,
      historyIndex: undefined,
      historyDraft: undefined,
    },
  });
}
