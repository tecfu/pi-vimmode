import type { Position } from "./types.ts";

export type PromptSnapshot = { text: string; cursor: Position };
export type PromptHistoryCommand = "undo" | "redo" | "undoEarlier" | "undoLater";

type HistoryNode = {
  snapshot: PromptSnapshot;
  index: number;
  parent?: HistoryNode;
  // Earlier siblings remain reachable by their chronological index.
  redo?: HistoryNode;
  beforeCursor?: Position;
  group?: object;
};

/** A tree of prompt edits, with a second index for stepping through all branches by age. */
export class PromptUndoTree {
  private readonly nodes: HistoryNode[] = [];
  private current?: HistoryNode;

  get canRedo(): boolean {
    return this.current?.redo !== undefined;
  }

  sync(snapshot: PromptSnapshot): void {
    if (!this.current || this.current.snapshot.text !== snapshot.text) {
      this.append(snapshot, this.current?.snapshot.cursor);
    }
  }

  record(before: PromptSnapshot, after: PromptSnapshot, group?: object): void {
    this.sync(before);
    if (before.text === after.text) return;
    if (group && this.current?.group === group && !this.current.redo) {
      this.current.snapshot = after;
      return;
    }
    this.append(after, before.cursor, group);
  }

  navigate(command: PromptHistoryCommand): PromptSnapshot | undefined {
    const from = this.current;
    if (!from) return;
    const to =
      command === "undo"
        ? from.parent
        : command === "redo"
          ? from.redo
          : this.nodes[from.index + (command === "undoEarlier" ? -1 : 1)];
    if (!to) return;
    from.group = undefined;
    // Redo follows the branch most recently visited from this parent.
    if (command === "undo") to.redo = from;
    else if (to.parent) to.parent.redo = to;
    this.current = to;
    return command === "undo" && from.beforeCursor
      ? { ...to.snapshot, cursor: from.beforeCursor }
      : to.snapshot;
  }

  private append(snapshot: PromptSnapshot, beforeCursor?: Position, group?: object): void {
    const node: HistoryNode = {
      snapshot,
      parent: this.current,
      index: this.nodes.length,
      beforeCursor,
      group,
    };
    if (this.current) this.current.redo = node;
    this.nodes.push(node);
    this.current = node;
  }
}
