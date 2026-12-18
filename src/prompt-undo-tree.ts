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

type StoredNode = {
  snapshot: PromptSnapshot;
  parent?: number;
  redo?: number;
  beforeCursor?: Position;
};

function isPosition(value: unknown): value is Position {
  if (!value || typeof value !== "object") return false;
  const { line, col } = value as Position;
  return Number.isSafeInteger(line) && line >= 0 && Number.isSafeInteger(col) && col >= 0;
}

function isStoredNode(value: unknown, index: number, count: number): value is StoredNode {
  if (!value || typeof value !== "object") return false;
  const { snapshot, parent, redo, beforeCursor } = value as StoredNode;
  return (
    typeof snapshot?.text === "string" &&
    isPosition(snapshot.cursor) &&
    (index === 0
      ? parent === undefined
      : Number.isInteger(parent) && parent! >= 0 && parent! < index) &&
    (redo === undefined || (Number.isInteger(redo) && redo > index && redo < count)) &&
    (beforeCursor === undefined || isPosition(beforeCursor))
  );
}

/** A tree of prompt edits, with a second index for stepping through all branches by age. */
export class PromptUndoTree {
  private readonly nodes: HistoryNode[] = [];
  private current?: HistoryNode;

  static deserialize(value: unknown): PromptUndoTree | undefined {
    if (!value || typeof value !== "object") return;
    const { version, current, nodes } = value as {
      version: unknown;
      current: number;
      nodes: unknown;
    };
    if (
      version !== 1 ||
      !Array.isArray(nodes) ||
      !Number.isInteger(current) ||
      current < 0 ||
      current >= nodes.length ||
      !nodes.every((node, index) => isStoredNode(node, index, nodes.length))
    )
      return;

    const tree = new PromptUndoTree();
    for (const { snapshot, beforeCursor } of nodes) {
      tree.nodes.push({ snapshot, beforeCursor, index: tree.nodes.length });
    }
    for (const [index, { parent, redo }] of nodes.entries()) {
      const node = tree.nodes[index]!;
      if (parent !== undefined) node.parent = tree.nodes[parent];
      if (redo !== undefined) {
        if (nodes[redo]?.parent !== index) return;
        node.redo = tree.nodes[redo];
      }
    }
    tree.current = tree.nodes[current];
    return tree;
  }

  serialize(): string | undefined {
    if (!this.current || this.nodes.length < 2) return;
    const nodes: StoredNode[] = this.nodes.map(({ snapshot, parent, redo, beforeCursor }) => ({
      snapshot,
      parent: parent?.index,
      redo: redo?.index,
      beforeCursor,
    }));
    return JSON.stringify({ version: 1, current: this.current.index, nodes });
  }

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
