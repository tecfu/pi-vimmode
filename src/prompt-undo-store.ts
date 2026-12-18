import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import { PromptUndoTree } from "./prompt-undo-tree.ts";

function historyPath(sessionFile: string): string {
  return `${sessionFile}.vim-undo.json`;
}

export function loadPromptUndo(sessionFile: string | undefined): PromptUndoTree {
  if (sessionFile) {
    try {
      const decoded: unknown = JSON.parse(readFileSync(historyPath(sessionFile), "utf8"));
      const tree = PromptUndoTree.deserialize(decoded);
      if (tree) return tree;
    } catch {
      // Absent, unreadable or malformed history must not prevent session startup.
    }
  }
  return new PromptUndoTree();
}

export function savePromptUndo(sessionFile: string | undefined, tree: PromptUndoTree): void {
  // Pi creates its file only when there is conversation to resume.
  if (!sessionFile || !existsSync(sessionFile)) return;
  const text = tree.serialize();
  if (!text) return;
  const path = historyPath(sessionFile);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
