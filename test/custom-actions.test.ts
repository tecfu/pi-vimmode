import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { VimCustomActionHandler, VimCustomActionSelection } from "../src/custom-actions.ts";

import { loadVimJsConfig } from "../src/config-js.ts";
import { createVimConfigPlan, resolveVimOptions } from "../src/config.ts";
import { readTranscriptSelection } from "../src/transcript-selection.ts";
import { VimEditor } from "../src/vim-editor.ts";

const editorTheme = {
  borderColor: (text: string) => text,
  selectList: {
    selectedText: (text: string) => text,
    description: (text: string) => text,
    noMatch: (text: string) => text,
    scrollInfo: (text: string) => text,
  },
} as any;

const editorKeybindings = {
  matches() {
    return false;
  },
  getKeys() {
    return [];
  },
  getDefinition() {
    return { defaultKeys: [] };
  },
  getConflicts() {
    return [];
  },
} as any;

function createTui(selection?: {
  hasActiveSelection?: () => boolean;
  getActiveSelectionText?: () => string | undefined;
}) {
  const writes: string[] = [];
  const overlays: unknown[] = [];
  const tui = {
    terminal: {
      rows: 24,
      columns: 80,
      write: (data: string) => writes.push(data),
    },
    requestRender() {},
    showOverlay(component: unknown) {
      overlays.push(component);
      return {
        hide() {},
        setHidden() {},
        isHidden() {
          return false;
        },
        focus() {},
        unfocus() {},
        isFocused() {
          return false;
        },
      };
    },
    getShowHardwareCursor() {
      return false;
    },
    setShowHardwareCursor() {},
    ...selection,
  } as any;
  return { tui, writes, overlays };
}

type ConfigFixture = {
  path: string;
  cleanup: () => void;
  write: (content: string) => void;
};

function fixture(): ConfigFixture {
  const dir = mkdtempSync(join(tmpdir(), "pi-vimmode-custom-action-"));
  const path = join(dir, "pi-vimmode.config.js");
  return {
    path,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    write: (content: string) => writeFileSync(path, content),
  };
}

async function configuredEditor(
  source: string,
  settings: Record<string, unknown> = {},
  selection?: {
    hasActiveSelection?: () => boolean;
    getActiveSelectionText?: () => string | undefined;
  },
  builtinCustomActions?: ReadonlyMap<string, VimCustomActionHandler>,
) {
  const f = fixture();
  f.write(source);
  const loaded = await loadVimJsConfig(f.path);
  expect(loaded.kind).toBe("success");
  if (loaded.kind !== "success") throw new Error("expected successful config");
  expect(loaded.warnings).toEqual([]);
  const resolved = resolveVimOptions({ piVimMode: settings }, undefined, loaded);
  const plan = createVimConfigPlan(resolved.options, resolved.warnings);
  const tuiState = createTui(selection);
  const editor = new VimEditor(
    tuiState.tui,
    editorTheme,
    editorKeybindings,
    { plan, diagnostics: { warnings: resolved.warnings }, customActions: resolved.customActions },
    { builtinCustomActions },
  );
  return { editor, loaded, resolved, fixture: f, tuiState };
}

async function flushAsyncAction() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function messageHistory(editor: VimEditor) {
  return (
    (editor as unknown as { modalState: { messageHistory?: Array<{ text: string }> } }).modalState
      .messageHistory ?? []
  );
}

test("loads a trusted function keymap target separately from serializable operations", async () => {
  const f = fixture();
  try {
    f.write(`
export default (vim) => {
  vim.keymap.set("v", "z", async ({ selection, host }) => {
    host.notify(selection ? selection.text : "none");
    return { replace: selection && selection.source === "prompt" ? selection.text.toUpperCase() : undefined };
  }, { desc: "Uppercase selected text" });
};
`);
    const loaded = await loadVimJsConfig(f.path);
    expect(loaded.kind).toBe("success");
    if (loaded.kind !== "success") throw new Error("expected success");
    expect(loaded.warnings).toEqual([]);
    expect(loaded.operations).toEqual([
      {
        kind: "map",
        mapping: {
          kind: "custom",
          actionId: "custom.1",
          key: "z",
          modes: ["visual", "visualLine", "visualBlock"],
          desc: "Uppercase selected text",
        },
      },
    ]);
    const handler = loaded.customActions.get("custom.1");
    expect(typeof handler).toBe("function");

    const resolved = resolveVimOptions(undefined, undefined, loaded);
    expect(resolved.customActions?.get("custom.1")).toBe(handler);
    expect(resolved.options.keymap?.scoped).toContainEqual({
      actionId: "custom.1",
      key: "z",
      modes: ["visual", "visualLine", "visualBlock"],
      desc: "Uppercase selected text",
    });
  } finally {
    f.cleanup();
  }
});

test("rejects custom function mappings outside normal and visual modes", async () => {
  const f = fixture();
  try {
    f.write(`
export default (vim) => {
  vim.keymap.set("i", "z", () => {});
  vim.keymap.set("o", "z", () => {});
  vim.keymap.set("n", "z", () => {});
};
`);
    const loaded = await loadVimJsConfig(f.path);
    expect(loaded.kind).toBe("success");
    if (loaded.kind !== "success") throw new Error("expected success");
    expect(loaded.warnings).toEqual([
      "global JS config: custom function mappings only support normal and visual modes",
      "global JS config: custom function mappings only support normal and visual modes",
    ]);
    expect(loaded.operations).toHaveLength(1);
  } finally {
    f.cleanup();
  }
});

test("calls a visual custom function with the prompt selection and applies replacement", async () => {
  const seen: VimCustomActionSelection[] = [];
  const configured = await configuredEditor(
    `
export default (vim) => {
  vim.keymap.set("v", "z", async ({ selection, host }) => {
    if (!selection) throw new Error("missing selection");
    globalThis.__vimSeenSelection = selection;
    host.notify("custom ran");
    return { replace: selection.source === "prompt" ? selection.text.toUpperCase() : selection.text };
  }, { desc: "Uppercase" });
};
`,
    { startMode: "normal" },
  );
  try {
    const { editor } = configured;
    editor.setText("hello world");
    editor.handleInput("0");
    editor.handleInput("V");
    editor.handleInput("v");
    editor.handleInput("l");
    editor.handleInput("l");
    editor.handleInput("l");
    editor.handleInput("z");
    await flushAsyncAction();

    expect(editor.getVimMode()).toBe("normal");
    expect(editor.getText()).toBe("HELLo world");
    seen.push(
      (globalThis as unknown as { __vimSeenSelection?: VimCustomActionSelection })
        .__vimSeenSelection as VimCustomActionSelection,
    );
    expect(seen[0]).toMatchObject({
      source: "prompt",
      mode: "visual",
      kind: "char",
      text: "hell",
      anchor: { line: 0, col: 0 },
      active: { line: 0, col: 3 },
      documentText: "hello world",
    });
    expect(messageHistory(editor).map((message) => message.text)).toContain("custom ran");
  } finally {
    delete (globalThis as unknown as { __vimSeenSelection?: unknown }).__vimSeenSelection;
    configured.fixture.cleanup();
  }
});

test("extracts linewise and blockwise visual selections for custom functions", async () => {
  const configured = await configuredEditor(
    `
export default (vim) => {
  vim.keymap.set("visualLine", "z", ({ selection }) => {
    globalThis.__vimLineSelection = selection;
  });
  vim.keymap.set("visualBlock", "z", ({ selection }) => {
    globalThis.__vimBlockSelection = selection;
  });
};
`,
    { startMode: "normal", keymap: { commands: { visualBlock: ["B"] } } },
  );
  try {
    const { editor } = configured;
    editor.setText("one\ntwo\nthree");
    editor.handleInput("g");
    editor.handleInput("g");
    editor.handleInput("V");
    editor.handleInput("j");
    editor.handleInput("z");
    await flushAsyncAction();
    expect(
      (globalThis as unknown as { __vimLineSelection?: VimCustomActionSelection })
        .__vimLineSelection,
    ).toMatchObject({
      source: "prompt",
      mode: "visualLine",
      kind: "line",
      text: "one\ntwo",
    });

    editor.setText("abcd\n1234");
    editor.handleInput("g");
    editor.handleInput("g");
    editor.handleInput("B");
    editor.handleInput("l");
    editor.handleInput("j");
    editor.handleInput("z");
    await flushAsyncAction();
    expect(
      (globalThis as unknown as { __vimBlockSelection?: VimCustomActionSelection })
        .__vimBlockSelection,
    ).toMatchObject({
      source: "prompt",
      mode: "visualBlock",
      kind: "block",
      text: "ab\n12",
    });
  } finally {
    delete (globalThis as unknown as { __vimLineSelection?: unknown }).__vimLineSelection;
    delete (globalThis as unknown as { __vimBlockSelection?: unknown }).__vimBlockSelection;
    configured.fixture.cleanup();
  }
});

test("skips an async replacement when the prompt changed while the handler ran", async () => {
  const configured = await configuredEditor(
    `
export default (vim) => {
  vim.keymap.set("v", "z", async ({ selection }) => {
    await Promise.resolve();
    return { replace: selection?.text.toUpperCase() ?? "" };
  });
};
`,
    { startMode: "normal" },
  );
  try {
    const { editor } = configured;
    editor.setText("abc");
    editor.handleInput("0");
    editor.handleInput("V");
    editor.handleInput("v");
    editor.handleInput("l");
    editor.handleInput("z");
    editor.setText("changed");
    await flushAsyncAction();
    expect(editor.getText()).toBe("changed");
    expect(editor.getVimMode()).toBe("normal");
    expect(messageHistory(editor).map((message) => message.text)).toContain(
      "custom action: prompt changed; replacement skipped",
    );
  } finally {
    configured.fixture.cleanup();
  }
});

test("reads fullscreen transcript selection through the feature-detected adapter", async () => {
  const configured = await configuredEditor(
    `
export default (vim) => {
  vim.keymap.set("n", "z", ({ selection, host }) => {
    globalThis.__vimTranscriptSelection = selection;
    host.setPromptText(selection ? selection.text : "no selection");
  });
};
`,
    { startMode: "normal" },
    {
      hasActiveSelection: () => true,
      getActiveSelectionText: () => "highlighted output",
    },
  );
  try {
    const { editor } = configured;
    editor.handleInput("z");
    await flushAsyncAction();
    expect(
      (globalThis as unknown as { __vimTranscriptSelection?: VimCustomActionSelection })
        .__vimTranscriptSelection,
    ).toEqual({ source: "transcript", text: "highlighted output" });
    expect(editor.getText()).toBe("highlighted output");

    expect(readTranscriptSelection(undefined)).toBeUndefined();
    expect(readTranscriptSelection({})).toBeUndefined();
    expect(
      readTranscriptSelection({
        hasActiveSelection: () => false,
        getActiveSelectionText: () => "ignored",
      }),
    ).toBeUndefined();
    expect(
      readTranscriptSelection({
        hasActiveSelection: () => true,
        getActiveSelectionText: () => "selected",
      }),
    ).toBe("selected");
    expect(
      readTranscriptSelection({
        getActiveSelectionText: () => {
          throw new Error("unavailable");
        },
      }),
    ).toBeUndefined();
  } finally {
    delete (globalThis as unknown as { __vimTranscriptSelection?: unknown })
      .__vimTranscriptSelection;
    configured.fixture.cleanup();
  }
});

test("supports host prompt helpers and returned side-effect directives", async () => {
  const configured = await configuredEditor(
    `
export default (vim) => {
  vim.keymap.set("n", "z", ({ host }) => {
    host.pasteToPrompt("B");
    return { notify: { text: "pasted", level: "warning" } };
  });
};
`,
    { startMode: "normal" },
  );
  try {
    const { editor } = configured;
    editor.setText("A");
    editor.handleInput("z");
    await flushAsyncAction();
    expect(editor.getText()).toBe("AB");
    expect(messageHistory(editor).map((message) => message.text)).toContain("pasted");
  } finally {
    configured.fixture.cleanup();
  }
});

test("contains custom handler errors and missing transcript selection", async () => {
  const configured = await configuredEditor(
    `
export default (vim) => {
  vim.keymap.set("n", "z", () => {
    throw new Error("boom");
  });
};
`,
    { startMode: "normal" },
  );
  try {
    const { editor } = configured;
    expect(() => editor.handleInput("z")).not.toThrow();
    await flushAsyncAction();
    expect(messageHistory(editor).map((message) => message.text)).toContain(
      "custom action failed: boom",
    );
  } finally {
    configured.fixture.cleanup();
  }
});

test("config loader keeps reusable handler functions on reload", async () => {
  const f = fixture();
  try {
    f.write(`
export default (vim) => {
  vim.keymap.set("n", "z", () => ({ setPromptText: "first" }));
};
`);
    const first = await loadVimJsConfig(f.path);
    expect(first.kind).toBe("success");
    if (first.kind !== "success") throw new Error("expected success");
    const firstHandler = first.customActions.get("custom.1") as VimCustomActionHandler;
    expect(typeof firstHandler).toBe("function");

    f.write(`
export default (vim) => {
  vim.keymap.set("n", "z", () => ({ setPromptText: "second" }));
};
`);
    const second = await loadVimJsConfig(f.path);
    expect(second.kind).toBe("success");
    if (second.kind !== "success") throw new Error("expected success");
    expect(second.customActions.get("custom.1")).not.toBe(firstHandler);
  } finally {
    f.cleanup();
  }
});

test("maps gd in normal and visual modes to the definition action", async () => {
  const seen: Array<VimCustomActionSelection | undefined> = [];
  const builtin = new Map<string, VimCustomActionHandler>([
    [
      "custom.definition",
      ({ selection, host }) => {
        seen.push(selection);
        host.showPopup("Definition: test", "line 1\nline 2");
      },
    ],
  ]);
  const configured = await configuredEditor(
    `export default () => {};`,
    { startMode: "normal" },
    {
      hasActiveSelection: () => true,
      getActiveSelectionText: () => "output symbol",
    },
    builtin,
  );
  try {
    const { editor, tuiState } = configured;
    editor.handleInput("g");
    editor.handleInput("d");
    await flushAsyncAction();
    expect(seen[0]).toEqual({ source: "transcript", text: "output symbol" });

    editor.setText("alpha beta");
    editor.handleInput("0");
    editor.handleInput("V");
    editor.handleInput("v");
    editor.handleInput("l");
    editor.handleInput("l");
    editor.handleInput("g");
    editor.handleInput("d");
    await flushAsyncAction();
    expect(seen[1]).toMatchObject({
      source: "prompt",
      mode: "visual",
      kind: "char",
      text: "alp",
      anchor: { line: 0, col: 0 },
      active: { line: 0, col: 2 },
    });
    expect(editor.getVimMode()).toBe("normal");
    expect(tuiState.overlays).toHaveLength(2);
    const rendered = (tuiState.overlays[0] as { render(width: number): string[] })
      .render(80)
      .join("\n");
    expect(rendered).toContain("Definition: test");
    expect(rendered).toContain("line 1");
    expect(rendered).toContain("line 2");
  } finally {
    configured.fixture.cleanup();
  }
});

test("does not delete the selection for visual gu, gU, or g~", async () => {
  for (const sequence of [
    ["g", "u"],
    ["g", "U"],
    ["g", "~"],
  ] as const) {
    const configured = await configuredEditor(`export default () => {};`, {
      startMode: "normal",
    });
    try {
      const { editor } = configured;
      editor.setText("ABC");
      editor.handleInput("0");
      editor.handleInput("V");
      editor.handleInput("v");
      editor.handleInput("l");
      for (const key of sequence) editor.handleInput(key);
      expect(editor.getText()).toBe("ABC");
      expect(editor.getVimMode()).toBe("visual");
    } finally {
      configured.fixture.cleanup();
    }
  }
});
