import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedVimEditorOptions, VimDiagnostics } from "../src/types.ts";

import {
  createVimConfigPlan,
  DEFAULT_VIM_OPTIONS,
  resolveVimOptions,
  type VimConfigLoadResult,
  type VimConfigPlan,
  type VimRuntimeConfiguration,
} from "../src/config.ts";
import { DEFAULT_VIM_QUEUE } from "../src/config.ts";
import { registerVimLifecycle } from "../src/lifecycle.ts";
import { PromptQueue } from "../src/prompt-queue.ts";
import { makeOpRecord } from "../src/queue-model.ts";
import { claimOf, livePath, postOp, readEnvelope, readOps, QueueFile } from "../src/queue-store.ts";
import { VimEditor, type VimEditorOptions } from "../src/vim-editor.ts";

type HookName =
  | "session_start"
  | "resources_discover"
  | "agent_start"
  | "agent_end"
  | "agent_settled"
  | "session_shutdown";
type Hook = (event: unknown, ctx: FakeContext) => void;
type Command = {
  description: string;
  handler: (args: string, ctx: FakeContext) => Promise<void> | void;
};

type FakeEditorComponent = (...args: unknown[]) => FakeEditor;

type FakeUi = {
  component?: FakeEditorComponent;
  setCalls: Array<FakeEditorComponent | undefined>;
  statuses: Array<[string, string]>;
  notifications: Array<[string, string]>;
  getEditorComponent: () => FakeEditorComponent | undefined;
  setEditorComponent: (component: FakeEditorComponent | undefined) => void;
  setStatus: (key: string, value: string) => void;
  notify: (message: string, level: string) => void;
};

type FakeContext = {
  cwd: string;
  ui: FakeUi;
  shutdownCalls: number;
  shutdown: () => void;
  /** Present only in tests that exercise session identity: the queue's durable wiring. */
  sessionManager?: {
    getSessionId: () => string;
    getSessionName?: () => string | undefined;
    getSessionFile?: () => string | undefined;
    getCwd?: () => string;
  };
};

type FakeEditor = {
  plan: VimConfigPlan;
  options: ResolvedVimEditorOptions;
  diagnostics: VimDiagnostics;
  busyCalls: boolean[];
  queueModeCalls: boolean[];
  reconfigureCalls: Array<[VimConfigPlan, VimDiagnostics]>;
  diagnosticsCalls: VimDiagnostics[];
  resetCount: number;
  resetOptions: Array<{ restoreHardwareCursorVisibility?: boolean } | undefined>;
  reconfigure: (plan: VimConfigPlan, diagnostics: VimDiagnostics) => void;
  updateDiagnostics: (diagnostics: VimDiagnostics) => void;
  resetTerminalCursorStyle: (options?: { restoreHardwareCursorVisibility?: boolean }) => void;
  setAgentBusy: (active: boolean) => void;
  setQueueMode: (active: boolean) => void;
};

function createUi(): FakeUi {
  const ui: FakeUi = {
    setCalls: [],
    statuses: [],
    notifications: [],
    getEditorComponent: () => ui.component,
    setEditorComponent: (component) => {
      ui.component = component;
      ui.setCalls.push(component);
    },
    setStatus: (key, value) => {
      ui.statuses.push([key, value]);
    },
    notify: (message, level) => {
      ui.notifications.push([message, level]);
    },
  };
  return ui;
}

function createContext(cwd = "/workspace"): FakeContext {
  const ctx: FakeContext = {
    cwd,
    ui: createUi(),
    shutdownCalls: 0,
    shutdown: () => {
      ctx.shutdownCalls += 1;
    },
  };
  return ctx;
}

function createRealEditor(
  configuration: VimRuntimeConfiguration,
  vimOptions?: VimEditorOptions,
  onOverlay: (component: unknown) => void = () => {},
): VimEditor {
  const tui = {
    terminal: { rows: 24, columns: 80, write: () => {} },
    requestRender: () => {},
    getShowHardwareCursor: () => false,
    setShowHardwareCursor: () => {},
    showOverlay: (component: unknown) => {
      onOverlay(component);
      return { hide: () => {} };
    },
  } as any;
  const theme = {
    borderColor: (text: string) => text,
    selectList: {
      selectedText: (text: string) => text,
      description: (text: string) => text,
      noMatch: (text: string) => text,
      scrollInfo: (text: string) => text,
    },
  } as any;
  const keybindings = {
    matches: () => false,
    getKeys: () => [],
    getDefinition: () => ({ defaultKeys: [] }),
    getConflicts: () => [],
  } as any;
  return new VimEditor(tui, theme, keybindings, configuration, vimOptions);
}

function createFakeEditor(configuration: VimRuntimeConfiguration): FakeEditor {
  const editor: FakeEditor = {
    plan: configuration.plan,
    options: configuration.plan.options,
    diagnostics: configuration.diagnostics,
    busyCalls: [],
    queueModeCalls: [],
    reconfigureCalls: [],
    diagnosticsCalls: [],
    resetCount: 0,
    resetOptions: [],
    reconfigure: (nextPlan, nextDiagnostics) => {
      editor.plan = nextPlan;
      editor.options = nextPlan.options;
      editor.diagnostics = nextDiagnostics;
      editor.reconfigureCalls.push([nextPlan, nextDiagnostics]);
    },
    updateDiagnostics: (nextDiagnostics) => {
      editor.diagnostics = nextDiagnostics;
      editor.diagnosticsCalls.push(nextDiagnostics);
    },
    resetTerminalCursorStyle: (options) => {
      editor.resetCount += 1;
      editor.resetOptions.push(options);
    },
    setAgentBusy: (active) => {
      editor.busyCalls.push(active);
    },
    setQueueMode: (active) => {
      editor.queueModeCalls.push(active);
    },
  };
  return editor;
}

function createLifecycleHarness(
  options: ResolvedVimEditorOptions[] = [
    DEFAULT_VIM_OPTIONS,
    { ...DEFAULT_VIM_OPTIONS, startMode: "normal" },
  ],
  useRealEditor = false,
) {
  const hooks = new Map<HookName, Hook>();
  const commands = new Map<string, Command>();
  const scheduled: Array<() => void> = [];
  const loadCalls: Array<{ cwd?: string }> = [];
  const createdEditors: FakeEditor[] = [];
  const realEditors: VimEditor[] = [];
  const shutdownCallbacks: Array<(() => void) | undefined> = [];
  const warnings: string[][] = [];
  const fatalLoads: boolean[] = [];
  const asyncLoads = new Set<number>();
  const rejectedLoads = new Set<number>();
  const deferredLoads = new Set<number>();
  const overlays: unknown[] = [];
  const resolveDeferred = new Map<number, (result: VimConfigLoadResult) => void>();
  const queuedMessages: Array<{ content: unknown; options: unknown }> = [];
  let loadIndex = 0;

  const pi = {
    on: (name: HookName, hook: Hook) => {
      hooks.set(name, hook);
    },
    registerCommand: (name: string, command: Command) => {
      commands.set(name, command);
    },
    sendUserMessage: (content: unknown, sendOptions?: unknown) => {
      queuedMessages.push({ content, options: sendOptions });
    },
  };

  registerVimLifecycle(pi as never, {
    loadOptions: (paths) => {
      loadCalls.push(paths);
      const load = loadIndex;
      const index = Math.min(load, options.length - 1);
      const option = options[index]!;
      const warning = warnings[Math.min(load, warnings.length - 1)] ?? [];
      const fatal = fatalLoads[load] ?? false;
      loadIndex += 1;
      if (rejectedLoads.has(load)) return Promise.reject(new Error("async load failed"));
      const result = {
        plan: createVimConfigPlan(option, warning),
        options: option,
        warnings: warning,
        fatal,
      };
      if (deferredLoads.has(load)) {
        return new Promise<VimConfigLoadResult>((resolve) => resolveDeferred.set(load, resolve));
      }
      return asyncLoads.has(load) ? Promise.resolve(result) : result;
    },
    createEditor: (_tui, _theme, _keybindings, configuration, vimOptions) => {
      shutdownCallbacks.push(vimOptions?.onShutdown);
      if (useRealEditor) {
        const editor = createRealEditor(configuration, vimOptions, (component) =>
          overlays.push(component),
        );
        realEditors.push(editor);
        return editor;
      }
      const editor = createFakeEditor(configuration);
      createdEditors.push(editor);
      return editor;
    },
    schedule: (callback) => {
      scheduled.push(callback);
    },
  });

  return {
    hooks,
    commands,
    queuedMessages,
    scheduled,
    loadCalls,
    createdEditors,
    realEditors,
    overlays,
    shutdownCallbacks,
    warnings,
    fatalLoads,
    asyncLoads,
    rejectedLoads,
    deferredLoads,
    resolveDeferred,
  };
}

test("prompt undo survives editor replacement, quit and resume in a fresh runtime", () => {
  const dir = mkdtempSync(join(tmpdir(), "vim-undo-"));
  const normal = { ...DEFAULT_VIM_OPTIONS, startMode: "normal", queueDir: dir } as const;
  function start(id: string, reason: "startup" | "resume" | "new") {
    const { hooks, realEditors } = createLifecycleHarness([normal], true);
    const ctx = createContext();
    const sessionFile = join(dir, `${id}.jsonl`);
    writeFileSync(sessionFile, "");
    ctx.sessionManager = { getSessionId: () => id, getSessionFile: () => sessionFile };
    hooks.get("session_start")?.({ reason }, ctx);
    const editor = () => {
      ctx.ui.component?.();
      const result = realEditors.at(-1)!;
      result.setText("");
      return result;
    };
    return { editor, quit: () => hooks.get("session_shutdown")?.({ reason: "quit" }, ctx) };
  }
  try {
    const runtime = start("first", "startup");
    const first = runtime.editor();
    first.setText("abc");
    for (const key of ["g", "g", "x", "u", "l", "x", "d", "d"]) first.handleInput(key);
    expect(first.getText()).toBe("");

    const replacement = runtime.editor();
    replacement.handleInput("u");
    expect(replacement.getText()).toBe("ac");
    replacement.handleInput("r");
    runtime.quit();

    const second = start("second", "new").editor();
    second.handleInput("u");
    expect(second.getText()).toBe("");

    const resumed = start("first", "resume").editor();
    for (const expected of ["ac", "abc", ""]) {
      resumed.handleInput("u");
      expect(resumed.getText()).toBe(expected);
    }
    for (const expected of ["abc", "bc", "ac", ""]) {
      resumed.handleInput("g");
      resumed.handleInput("+");
      expect(resumed.getText()).toBe(expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registers Pi lifecycle hooks", () => {
  const { hooks } = createLifecycleHarness();

  expect([...hooks.keys()].sort()).toEqual([
    "agent_end",
    "agent_settled",
    "agent_start",
    "resources_discover",
    "session_shutdown",
    "session_start",
  ]);
});

test("session start installs immediately and schedules one delayed reinstall", () => {
  const { hooks, scheduled, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("session_start")?.({}, ctx);

  expect(ctx.ui.setCalls).toHaveLength(1);
  expect(ctx.ui.statuses).toEqual([["pi-vimmode", "vim"]]);
  expect(scheduled).toHaveLength(1);
  expect(loadCalls).toEqual([{ cwd: "/repo" }]);
});

test("resource discovery installs immediately and schedules one delayed reinstall", () => {
  const { hooks, scheduled, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("resources_discover")?.({}, ctx);

  expect(ctx.ui.setCalls).toHaveLength(1);
  expect(scheduled).toHaveLength(1);
  expect(loadCalls).toEqual([{ cwd: "/repo" }]);
});

test("agent end installs immediately without delayed reinstall", () => {
  const { hooks, scheduled, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);

  expect(ctx.ui.setCalls).toHaveLength(1);
  expect(scheduled).toHaveLength(0);
  expect(loadCalls).toEqual([{ cwd: "/repo" }]);
});

test("agent end reports async install failures", async () => {
  const { hooks, asyncLoads } = createLifecycleHarness();
  const ctx = createContext("/repo");
  asyncLoads.add(0);
  ctx.ui.setStatus = () => {
    throw new Error("current context failed");
  };

  hooks.get("agent_end")?.({}, ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(ctx.ui.notifications).toContainEqual([
    "pi-vimmode install failed: current context failed",
    "error",
  ]);
});

test("agent start marks existing editors busy without installing", () => {
  const { hooks, createdEditors, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  expect(() => hooks.get("agent_start")?.({}, ctx)).not.toThrow();
  expect(ctx.ui.setCalls).toEqual([]);
  expect(loadCalls).toEqual([]);

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  const first = factory({}, {}, {});
  const second = factory({}, {}, {});

  hooks.get("agent_start")?.({}, ctx);

  expect(createdEditors).toEqual([first, second]);
  expect(first.busyCalls).toEqual([true]);
  expect(second.busyCalls).toEqual([true]);
  expect(ctx.ui.setCalls).toEqual([factory]);
});

test("editors created during agent busy state start busy", () => {
  const { hooks, createdEditors } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  hooks.get("agent_start")?.({}, ctx);
  factory({}, {}, {});

  expect(createdEditors[0]!.busyCalls).toEqual([true]);
});

test("agent end marks tracked editors idle while preserving install behavior", () => {
  const { hooks, createdEditors, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});
  hooks.get("agent_start")?.({}, ctx);
  hooks.get("agent_end")?.({}, ctx);

  expect(createdEditors[0]!.busyCalls).toEqual([true, false]);
  expect(ctx.ui.setCalls).toEqual([factory]);
  expect(loadCalls).toEqual([{ cwd: "/repo" }, { cwd: "/repo" }]);
});

test("uses public editor factory API without inspecting foreign wrappers", async () => {
  const { hooks, commands } = createLifecycleHarness();
  const ctx = createContext("/repo");
  const foreignFactory = (() => ({
    resetTerminalCursorStyle: () => {},
    setAgentBusy: () => {},
  })) as unknown as FakeEditorComponent;
  ctx.ui.component = foreignFactory;

  hooks.get("session_start")?.({}, ctx);
  expect(ctx.ui.component).not.toBe(foreignFactory);

  await commands.get("vimmode")?.handler("off", ctx);
  expect(ctx.ui.component).toBe(foreignFactory);
});

test("does not overwrite a foreign factory installed after Vim", async () => {
  const { hooks, commands } = createLifecycleHarness();
  const ctx = createContext("/repo");
  const foreignFactory = (() => ({
    resetTerminalCursorStyle: () => {},
    setAgentBusy: () => {},
  })) as unknown as FakeEditorComponent;

  hooks.get("session_start")?.({}, ctx);
  ctx.ui.component = foreignFactory;
  hooks.get("agent_end")?.({}, ctx);

  expect(ctx.ui.component).toBe(foreignFactory);
  await commands.get("vimmode")?.handler("off", ctx);
  expect(ctx.ui.component).toBe(foreignFactory);
});

test("stable factory avoids component churn", () => {
  const { hooks } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  hooks.get("agent_end")?.({}, ctx);

  expect(ctx.ui.setCalls).toEqual([factory]);
  expect(ctx.ui.statuses).toEqual([
    ["pi-vimmode", "vim"],
    ["pi-vimmode", "vim"],
  ]);
});

test("editor factory wires shutdown requests to ExtensionContext.shutdown", () => {
  const { hooks, shutdownCallbacks } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});

  shutdownCallbacks[0]?.();

  expect(ctx.shutdownCalls).toBe(1);
});

test("multiple installs reuse one editor factory reference", () => {
  const { hooks } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  ctx.ui.component = undefined;
  hooks.get("agent_end")?.({}, ctx);

  expect(ctx.ui.setCalls).toHaveLength(2);
  expect(ctx.ui.setCalls[0]).toBe(ctx.ui.setCalls[1]);
});

test("settings refresh reconfigures active editors and updates new editor options", () => {
  const { hooks, warnings, createdEditors, loadCalls } = createLifecycleHarness();
  warnings.push([], ["bad config"]);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});
  hooks.get("agent_end")?.({}, ctx);
  factory({}, {}, {});

  expect(loadCalls).toEqual([{ cwd: "/repo" }, { cwd: "/repo" }]);
  expect(ctx.ui.statuses).toEqual([
    ["pi-vimmode", "vim"],
    ["pi-vimmode", "vim ⚠"],
  ]);
  expect(createdEditors.map((editor) => editor.options.startMode)).toEqual(["normal", "normal"]);
  expect(createdEditors.map((editor) => editor.diagnostics.warnings)).toEqual([
    ["bad config"],
    ["bad config"],
  ]);
  expect(createdEditors[0]!.reconfigureCalls).toHaveLength(1);
});

test("fatal first load commits its usable JSON-backed plan", () => {
  const { hooks, fatalLoads, warnings, createdEditors } = createLifecycleHarness([
    { ...DEFAULT_VIM_OPTIONS, startMode: "normal" },
  ]);
  fatalLoads.push(true);
  warnings.push(["fatal JS config"]);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  ctx.ui.setCalls[0]!({}, {}, {});

  expect(createdEditors[0]?.options.startMode).toBe("normal");
  expect(createdEditors[0]?.diagnostics.warnings).toEqual(["fatal JS config"]);
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim ⚠"]);
});

test("async loads commit success and preserve it after rejection", async () => {
  const { hooks, asyncLoads, rejectedLoads, createdEditors } = createLifecycleHarness([
    { ...DEFAULT_VIM_OPTIONS, startMode: "normal" },
    DEFAULT_VIM_OPTIONS,
  ]);
  asyncLoads.add(0);
  rejectedLoads.add(1);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});

  hooks.get("agent_end")?.({}, ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  factory({}, {}, {});

  expect(createdEditors.map((editor) => editor.options.startMode)).toEqual(["normal", "normal"]);
  expect(createdEditors[1]?.diagnostics.warnings).toEqual([
    "global JS config: failed to load (async load failed)",
  ]);
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim ⚠"]);
});

test("newer async refresh alone reconfigures active editors", async () => {
  const initial = { ...DEFAULT_VIM_OPTIONS, startMode: "normal" as const };
  const stale = resolveVimOptions({
    piVimMode: { startMode: "normal", keymap: { commands: { openLineBelow: [",s"] } } },
  }).options;
  const newest = resolveVimOptions({
    piVimMode: { startMode: "insert", keymap: { commands: { openLineBelow: [",n"] } } },
  }).options;
  const { hooks, deferredLoads, resolveDeferred, createdEditors } = createLifecycleHarness([
    initial,
    stale,
    newest,
  ]);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  ctx.ui.component?.({}, {}, {});
  deferredLoads.add(1).add(2);
  hooks.get("agent_end")?.({}, ctx);
  hooks.get("agent_end")?.({}, ctx);
  const newestPlan = createVimConfigPlan(newest, []);
  resolveDeferred.get(2)?.({
    plan: newestPlan,
    options: newest,
    warnings: [],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  resolveDeferred.get(1)?.({
    plan: createVimConfigPlan(stale, ["stale"]),
    options: stale,
    warnings: ["stale"],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(createdEditors[0]?.reconfigureCalls).toEqual([[newestPlan, { warnings: [] }]]);
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim"]);
  ctx.ui.component?.({}, {}, {});
  expect(createdEditors[1]?.plan).toBe(newestPlan);
});

test("older async refresh cannot commit after a newer refresh starts", async () => {
  const initial = { ...DEFAULT_VIM_OPTIONS, startMode: "normal" as const };
  const stale = resolveVimOptions({
    piVimMode: { startMode: "normal", keymap: { commands: { openLineBelow: [",s"] } } },
  }).options;
  const newest = { ...DEFAULT_VIM_OPTIONS, startMode: "insert" as const };
  const { hooks, deferredLoads, resolveDeferred, createdEditors } = createLifecycleHarness([
    initial,
    stale,
    newest,
  ]);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  ctx.ui.component?.({}, {}, {});
  deferredLoads.add(1).add(2);
  hooks.get("agent_end")?.({}, ctx);
  hooks.get("agent_end")?.({}, ctx);
  resolveDeferred.get(1)?.({
    plan: createVimConfigPlan(stale, ["stale"]),
    options: stale,
    warnings: ["stale"],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(createdEditors[0]?.reconfigureCalls).toEqual([]);

  const newestPlan = createVimConfigPlan(newest, []);
  resolveDeferred.get(2)?.({
    plan: newestPlan,
    options: newest,
    warnings: [],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(createdEditors[0]?.reconfigureCalls).toEqual([[newestPlan, { warnings: [] }]]);
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim"]);
});

test("lookup-only reload changes live editor binding", async () => {
  const normal = { ...DEFAULT_VIM_OPTIONS, startMode: "normal" as const };
  const { hooks, deferredLoads, resolveDeferred, realEditors } = createLifecycleHarness(
    [normal, normal],
    true,
  );
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  ctx.ui.component?.({}, {}, {});
  const editor = realEditors[0]!;
  const updatedOptions = {
    ...normal,
    keymap: {
      ...normal.keymap!,
      scoped: [
        ...normal.keymap!.scoped,
        { actionId: "command.openLineBelow" as const, key: "x", modes: ["normal"] as const },
      ],
    },
  };
  const lookupOnlyPlan = createVimConfigPlan(updatedOptions, []);
  deferredLoads.add(1);
  hooks.get("agent_end")?.({}, ctx);
  resolveDeferred.get(1)?.({
    plan: lookupOnlyPlan,
    options: updatedOptions,
    warnings: [],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  editor.setText("one\ntwo");
  editor.handleInput("g");
  editor.handleInput("g");
  editor.handleInput("x");
  expect(editor.getText()).toBe("one\n\ntwo");
  expect(editor.getVimMode()).toBe("insert");
});

test("stale async refresh cannot install into an older context", async () => {
  const { hooks, deferredLoads, resolveDeferred, shutdownCallbacks } = createLifecycleHarness();
  deferredLoads.add(0).add(1);
  const older = createContext("/older");
  const newer = createContext("/newer");

  hooks.get("agent_end")?.({}, older);
  hooks.get("agent_end")?.({}, newer);
  const result = {
    plan: createVimConfigPlan(DEFAULT_VIM_OPTIONS, []),
    options: DEFAULT_VIM_OPTIONS,
    warnings: [],
    fatal: false,
  };
  resolveDeferred.get(1)?.(result);
  await new Promise((resolve) => setTimeout(resolve, 0));
  resolveDeferred.get(0)?.(result);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(older.ui.component).toBeUndefined();
  newer.ui.component?.({}, {}, {});
  shutdownCallbacks[0]?.();
  expect(older.shutdownCalls).toBe(0);
  expect(newer.shutdownCalls).toBe(1);
});

test("shutdown invalidates pending loads and delayed installs before next session", async () => {
  const { hooks, scheduled, deferredLoads, resolveDeferred, loadCalls } = createLifecycleHarness();
  deferredLoads.add(0);
  const oldContext = createContext("/old");
  const nextContext = createContext("/next");
  const nativeFactory = (() => ({}) as FakeEditor) as unknown as FakeEditorComponent;

  hooks.get("session_start")?.({}, oldContext);
  expect(loadCalls).toEqual([{ cwd: "/old" }]);
  hooks.get("session_shutdown")?.({ reason: "new" }, oldContext);
  scheduled[0]!();
  expect(loadCalls).toEqual([{ cwd: "/old" }]);

  resolveDeferred.get(0)?.({
    plan: createVimConfigPlan(DEFAULT_VIM_OPTIONS, []),
    options: DEFAULT_VIM_OPTIONS,
    warnings: [],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(oldContext.ui.component).toBeUndefined();

  nextContext.ui.component = nativeFactory;
  hooks.get("session_start")?.({}, nextContext);

  expect(nextContext.ui.component).not.toBe(nativeFactory);
  expect(nextContext.ui.setCalls).toHaveLength(1);
});

test("async install cannot reactivate editor after vimmode off", async () => {
  const { hooks, commands, deferredLoads, resolveDeferred } = createLifecycleHarness();
  deferredLoads.add(0);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  await commands.get("vimmode")?.handler("off", ctx);
  resolveDeferred.get(0)?.({
    plan: createVimConfigPlan(DEFAULT_VIM_OPTIONS, []),
    options: DEFAULT_VIM_OPTIONS,
    warnings: [],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(ctx.ui.component).toBeUndefined();
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim off"]);
});

test("fatal reload recovery preserves live grammar and clears diagnostics", () => {
  const normal = { ...DEFAULT_VIM_OPTIONS, startMode: "normal" as const };
  const { hooks, fatalLoads, warnings, realEditors } = createLifecycleHarness(
    [normal, normal, normal],
    true,
  );
  fatalLoads.push(false, true, false);
  warnings.push([], ["fatal JS config"], []);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  ctx.ui.component?.({}, {}, {});
  const editor = realEditors[0]!;
  editor.setText("one\ntwo");
  editor.handleInput("d");
  expect(editor.getPendingOperator()).toBe("d");

  hooks.get("agent_end")?.({}, ctx);
  hooks.get("agent_end")?.({}, ctx);

  expect(editor.getPendingOperator()).toBe("d");
  expect(
    (editor as unknown as { configuration: VimRuntimeConfiguration }).configuration.diagnostics,
  ).toEqual({ warnings: [] });
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim"]);
});

test("fatal reload updates diagnostics but preserves last-known-good options", () => {
  const { hooks, fatalLoads, warnings, createdEditors } = createLifecycleHarness();
  fatalLoads.push(false, true);
  warnings.push([], ["fatal JS config"]);
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});
  hooks.get("agent_end")?.({}, ctx);
  factory({}, {}, {});

  expect(createdEditors.map((editor) => editor.options.startMode)).toEqual(["insert", "insert"]);
  expect(createdEditors.map((editor) => editor.diagnostics.warnings)).toEqual([
    ["fatal JS config"],
    ["fatal JS config"],
  ]);
  expect(createdEditors[0]!.reconfigureCalls).toHaveLength(0);
  expect(createdEditors[0]!.diagnosticsCalls).toEqual([{ warnings: ["fatal JS config"] }]);
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim ⚠"]);
});

test("unchanged delayed refresh does not reset active editor state", () => {
  const normal = { ...DEFAULT_VIM_OPTIONS, startMode: "normal" as const };
  const { hooks, scheduled, createdEditors } = createLifecycleHarness([normal, normal]);
  const ctx = createContext("/repo");

  hooks.get("session_start")?.({}, ctx);
  ctx.ui.component?.({}, {}, {});
  scheduled[0]!();

  expect(createdEditors[0]!.reconfigureCalls).toHaveLength(0);
});

test("delayed async reinstall reports current-context failures", async () => {
  const normal = { ...DEFAULT_VIM_OPTIONS, startMode: "normal" as const };
  const { hooks, scheduled, deferredLoads, resolveDeferred } = createLifecycleHarness([
    normal,
    normal,
  ]);
  const ctx = createContext("/repo");

  hooks.get("session_start")?.({}, ctx);
  deferredLoads.add(1);
  scheduled[0]!();
  ctx.ui.setStatus = () => {
    throw new Error("stale context");
  };
  resolveDeferred.get(1)?.({
    plan: createVimConfigPlan(normal, []),
    options: normal,
    warnings: [],
    fatal: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(ctx.ui.component).toBeDefined();
  expect(ctx.ui.notifications).toContainEqual([
    "pi-vimmode install failed: stale context",
    "error",
  ]);
});

test("delayed reinstall refreshes settings and catches stale context failures", () => {
  const { hooks, scheduled, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("session_start")?.({}, ctx);
  scheduled[0]!();

  expect(loadCalls).toEqual([{ cwd: "/repo" }, { cwd: "/repo" }]);

  let failStatus = false;
  ctx.ui.setStatus = () => {
    if (failStatus) throw new Error("stale context");
  };
  hooks.get("session_start")?.({}, ctx);
  failStatus = true;

  expect(() => scheduled[1]!()).not.toThrow();
});

test("immediate install failures surface", () => {
  const { hooks } = createLifecycleHarness();
  const ctx = createContext("/repo");
  ctx.ui.setStatus = () => {
    throw new Error("startup failed");
  };

  expect(() => hooks.get("agent_end")?.({}, ctx)).toThrow("startup failed");
});

test("session shutdown routes cursor visibility restoration by reason", () => {
  const cases = [
    ["quit", false],
    ["reload", true],
    ["new", true],
    ["resume", true],
    ["fork", true],
  ] as const;

  for (const [reason, restoreHardwareCursorVisibility] of cases) {
    const { hooks, createdEditors } = createLifecycleHarness();
    const ctx = createContext("/repo");

    expect(() => hooks.get("session_shutdown")?.({ reason }, ctx)).not.toThrow();

    hooks.get("agent_end")?.({}, ctx);
    const factory = ctx.ui.setCalls[0]!;
    factory({}, {}, {});
    factory({}, {}, {});
    hooks.get("agent_start")?.({}, ctx);

    hooks.get("session_shutdown")?.({ reason }, ctx);
    hooks.get("session_shutdown")?.({ reason }, ctx);

    expect(createdEditors.map((editor) => editor.busyCalls)).toEqual([[true], [true]]);
    expect(createdEditors.map((editor) => editor.resetCount)).toEqual([1, 1]);
    expect(createdEditors.map((editor) => editor.resetOptions)).toEqual([
      [{ restoreHardwareCursorVisibility }],
      [{ restoreHardwareCursorVisibility }],
    ]);
  }
});

test("vimmode command reloads options without toggling", async () => {
  const { hooks, commands, createdEditors, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("session_start")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});

  await commands.get("vimmode")?.handler("reload", ctx);
  factory({}, {}, {});

  expect(loadCalls).toEqual([{ cwd: "/repo" }, { cwd: "/repo" }]);
  expect(ctx.ui.component).toBe(factory);
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode reloaded", "info"]);
  expect(createdEditors.map((editor) => editor.options.startMode)).toEqual(["normal", "normal"]);
});

test("vimmode reload stays disabled after refreshing options", async () => {
  const { hooks, commands, loadCalls } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("session_start")?.({}, ctx);
  await commands.get("vimmode")?.handler("off", ctx);
  await commands.get("vimmode")?.handler("reload", ctx);

  expect(loadCalls).toEqual([{ cwd: "/repo" }, { cwd: "/repo" }]);
  expect(ctx.ui.component).toBeUndefined();
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode config reloaded (disabled)", "info"]);
});

test("stale vimmode reload cannot reinstall an older context", async () => {
  const { hooks, commands, deferredLoads, resolveDeferred, shutdownCallbacks } =
    createLifecycleHarness();
  const older = createContext("/older");
  const newer = createContext("/newer");

  hooks.get("session_start")?.({}, older);
  deferredLoads.add(1);
  const reload = commands.get("vimmode")?.handler("reload", older);
  hooks.get("agent_end")?.({}, newer);
  resolveDeferred.get(1)?.({
    plan: createVimConfigPlan(DEFAULT_VIM_OPTIONS, []),
    options: DEFAULT_VIM_OPTIONS,
    warnings: [],
    fatal: false,
  });
  await reload;

  newer.ui.component?.({}, {}, {});
  shutdownCallbacks[0]?.();
  expect(older.shutdownCalls).toBe(0);
  expect(newer.shutdownCalls).toBe(1);
  expect(older.ui.notifications).toEqual([]);
});

test("vimmode command toggles editor off and on", async () => {
  const { hooks, commands, createdEditors } = createLifecycleHarness();
  const ctx = createContext("/repo");

  hooks.get("agent_end")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});
  hooks.get("agent_start")?.({}, ctx);

  await commands.get("vimmode")?.handler("", ctx);

  expect(createdEditors[0]!.busyCalls).toEqual([true]);
  expect(createdEditors[0]!.resetCount).toBe(1);
  expect(ctx.ui.component).toBeUndefined();
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim off"]);
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode disabled", "info"]);

  hooks.get("session_shutdown")?.({}, ctx);
  expect(createdEditors[0]!.resetCount).toBe(1);

  await commands.get("vimmode")?.handler("", ctx);

  expect(ctx.ui.component).toBe(factory);
  expect(ctx.ui.statuses.at(-1)).toEqual(["pi-vimmode", "vim"]);
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode enabled", "info"]);
});

test("vimmode queue subcommand toggles queue mode on tracked and new editors", async () => {
  const { hooks, commands, createdEditors } = createLifecycleHarness();
  const ctx = createContext("/repo");
  hooks.get("session_start")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});

  await commands.get("vimmode")?.handler("queue", ctx);
  expect(createdEditors[0]!.queueModeCalls).toEqual([true]);
  expect(ctx.ui.notifications.at(-1)?.[0]).toContain("queue mode enabled");

  factory({}, {}, {});
  expect(createdEditors[1]!.queueModeCalls).toEqual([true]);

  await commands.get("vimmode")?.handler("queue off", ctx);
  expect(createdEditors[0]!.queueModeCalls).toEqual([true, false]);

  await commands.get("vimmode")?.handler("queue status", ctx);
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode queue mode disabled", "info"]);

  await commands.get("vimmode")?.handler("queue sideways", ctx);
  expect(ctx.ui.notifications.at(-1)).toEqual([
    "Usage: /vimmode queue [on|off|toggle|status]",
    "warning",
  ]);
});

test("queue mode holds submits and delivers them one per settle", async () => {
  const { hooks, commands, realEditors, queuedMessages } = createLifecycleHarness(undefined, true);
  const ctx = createContext("/repo");
  hooks.get("session_start")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});
  hooks.get("agent_start")?.({}, ctx);
  await commands.get("vimmode")?.handler("queue on", ctx);

  const editor = realEditors[0]!;
  for (const key of ["n", "e", "x", "t"]) editor.handleInput(key);
  editor.handleInput("\r");

  // Held in pi-vimmode's own queue: Pi sees nothing until the turn settles,
  // which is what lets the manager delete or reorder a prompt first.
  expect(queuedMessages).toEqual([]);
  expect(editor.getText()).toBe("");
  for (const key of ["l", "a", "t", "e", "r"]) editor.handleInput(key);
  editor.handleInput("\r");
  expect(editor.render(60).join("")).toContain("QUEUE 2");

  hooks.get("agent_end")?.({}, ctx);
  hooks.get("agent_settled")?.({}, ctx);
  expect(queuedMessages).toEqual([{ content: "next", options: { deliverAs: "followUp" } }]);

  hooks.get("agent_start")?.({}, ctx);
  hooks.get("agent_end")?.({}, ctx);
  hooks.get("agent_settled")?.({}, ctx);
  expect(queuedMessages.map((entry) => entry.content)).toEqual(["next", "later"]);
});

test("queued prompts deleted before delivery are never sent to Pi", async () => {
  const { hooks, commands, realEditors, queuedMessages } = createLifecycleHarness(undefined, true);
  const ctx = createContext("/repo");
  hooks.get("session_start")?.({}, ctx);
  ctx.ui.setCalls[0]!({}, {}, {});
  hooks.get("agent_start")?.({}, ctx);
  await commands.get("vimmode")?.handler("queue on", ctx);

  const editor = realEditors[0]!;
  for (const key of ["o", "n", "e"]) editor.handleInput(key);
  editor.handleInput("\r");
  for (const key of ["t", "w", "o"]) editor.handleInput(key);
  editor.handleInput("\r");

  const queue = editor.getPromptQueue();
  expect(queue?.list().map((item) => item.text)).toEqual(["one", "two"]);
  expect(queue?.remove(1)).toBe(true);

  hooks.get("agent_end")?.({}, ctx);
  hooks.get("agent_settled")?.({}, ctx);
  expect(queuedMessages.map((entry) => entry.content)).toEqual(["one"]);
});

test("gz in normal mode toggles queue mode for tracked and later editors", async () => {
  const { hooks, commands, realEditors } = createLifecycleHarness(undefined, true);
  const ctx = createContext("/repo");
  hooks.get("session_start")?.({}, ctx);
  const factory = ctx.ui.setCalls[0]!;
  factory({}, {}, {});
  const editor = realEditors[0]!;

  editor.handleInput("\x1b");
  expect(editor.getVimMode()).toBe("normal");

  editor.handleInput("g");
  editor.handleInput("z");
  expect(editor.getQueueMode()).toBe(true);
  expect(editor.render(60).join("\n")).toContain("QUEUE");

  await commands.get("vimmode")?.handler("queue status", ctx);
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode queue mode enabled", "info"]);

  factory({}, {}, {});
  expect(realEditors[1]!.getQueueMode()).toBe(true);

  editor.handleInput("g");
  editor.handleInput("z");
  expect(editor.getQueueMode()).toBe(false);
  await commands.get("vimmode")?.handler("queue status", ctx);
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode queue mode disabled", "info"]);
});

test("keyboard toggling announces the queue mode switch", async () => {
  const { hooks, realEditors } = createLifecycleHarness(undefined, true);
  const ctx = createContext("/repo");
  hooks.get("session_start")?.({}, ctx);
  ctx.ui.setCalls[0]!({}, {}, {});
  const editor = realEditors[0]!;

  editor.handleInput("\x1b");
  editor.handleInput("g");
  editor.handleInput("z");
  expect(ctx.ui.notifications.at(-1)).toEqual([
    "pi-vimmode queue mode enabled: submits during a running turn are queued as follow-ups",
    "info",
  ]);

  editor.handleInput("g");
  editor.handleInput("z");
  expect(ctx.ui.notifications.at(-1)).toEqual(["pi-vimmode queue mode disabled", "info"]);
});

/** Adoption refuses a live owner, so the test needs a pid that is provably not running. */
function deadPid(): number {
  for (let candidate = 4_000_000; candidate > 1; candidate -= 97_337) {
    try {
      process.kill(candidate, 0);
    } catch {
      return candidate;
    }
  }
  throw new Error("no dead pid available");
}

test("piVimMode.queueDir moves the store and a resume adopts the thread it came from", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vimmode-queue-dir-"));
  try {
    // A session that is no longer running, with one prompt still waiting in its file.
    const oldSessionFile = join(dir, "old-session.jsonl");
    const oldFile = new QueueFile(dir);
    oldFile.bind({
      sessionId: "sess-old",
      name: "old",
      cwd: "/repo",
      pid: deadPid(),
      sessionFile: oldSessionFile,
    });
    const seed = new PromptQueue({
      author: () => ({ session: "old", sessionId: "sess-old", cwd: "/repo", via: "tool" as const }),
    });
    seed.attach(oldFile);
    seed.enqueue("finish the migration");

    // pi resume hands the thread a brand-new id, so without adoption the prompt is simply gone.
    const { hooks } = createLifecycleHarness([{ ...DEFAULT_VIM_OPTIONS, queueDir: dir }]);
    const ctx = createContext("/repo");
    ctx.sessionManager = {
      getSessionId: () => "sess-new",
      getSessionName: () => "new",
      getSessionFile: () => join(dir, "new-session.jsonl"),
      getCwd: () => "/repo",
    };
    hooks.get("session_start")?.({ previousSessionFile: oldSessionFile }, ctx);

    expect(existsSync(livePath(dir, "sess-new"))).toBe(true);
    expect((readEnvelope(dir, "sess-new")?.log.entries ?? []).map((entry) => entry.text)).toEqual([
      "finish the migration",
    ]);
    // The adopted file is archived, not duplicated: the prompt has one home.
    expect(existsSync(livePath(dir, "sess-old"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("piVimMode.queue.peerTrust manual leaves a posted op in the inbox", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vimmode-queue-trust-"));
  try {
    const target = {
      sessionId: "sess-target",
      name: "target",
      cwd: "/repo",
      pid: process.pid,
    };
    postOp(
      dir,
      claimOf(target)[0] ?? target.sessionId,
      makeOpRecord(
        { session: "planner", sessionId: "sess-planner", cwd: "/repo" },
        { sessionId: target.sessionId, revision: 0 },
        {
          kind: "add",
          draft: {
            text: "rebase before you continue",
            author: { session: "planner", sessionId: "sess-planner", cwd: "/repo", via: "tool" },
          },
        },
        Date.now(),
      ),
    );

    const { hooks } = createLifecycleHarness([
      {
        ...DEFAULT_VIM_OPTIONS,
        queueDir: dir,
        queue: { ...DEFAULT_VIM_QUEUE, peerTrust: "manual" },
      },
    ]);
    const ctx = createContext("/repo");
    ctx.sessionManager = {
      getSessionId: () => target.sessionId,
      getSessionName: () => target.name,
      getCwd: () => "/repo",
    };
    hooks.get("session_start")?.({}, ctx);

    // Nothing was applied, and nothing was thrown away either: the op waits to be released.
    expect(readEnvelope(dir, target.sessionId)?.log.entries ?? []).toEqual([]);
    expect(readOps(dir, claimOf(target))).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("piVimMode.queue.peerTrust auto applies a posted op at session start", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vimmode-queue-auto-"));
  try {
    const target = { sessionId: "sess-auto", name: "auto", cwd: "/repo", pid: process.pid };
    postOp(
      dir,
      claimOf(target)[0] ?? target.sessionId,
      makeOpRecord(
        { session: "planner", sessionId: "sess-planner", cwd: "/repo" },
        { sessionId: target.sessionId, revision: 0 },
        {
          kind: "add",
          draft: {
            text: "rebase before you continue",
            author: { session: "planner", sessionId: "sess-planner", cwd: "/repo", via: "tool" },
          },
        },
        Date.now(),
      ),
    );

    const { hooks } = createLifecycleHarness([{ ...DEFAULT_VIM_OPTIONS, queueDir: dir }]);
    const ctx = createContext("/repo");
    ctx.sessionManager = {
      getSessionId: () => target.sessionId,
      getSessionName: () => target.name,
      getCwd: () => "/repo",
    };
    hooks.get("session_start")?.({}, ctx);

    expect(
      (readEnvelope(dir, target.sessionId)?.log.entries ?? []).map((entry) => entry.text),
    ).toEqual(["rebase before you continue"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type ManagerComponent = {
  handleInput(data: string): void;
  render(width: number): string[];
};

test("the manager the editor opens reads the store, including another session's queue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vimmode-manager-"));
  try {
    // Another session, with one prompt it typed itself.
    const peerFile = new QueueFile(dir);
    peerFile.bind({ sessionId: "sess_peer", name: "peer", cwd: "/other", pid: deadPid() });
    const seed = new PromptQueue({
      author: () => ({
        session: "peer",
        sessionId: "sess_peer",
        cwd: "/other",
        via: "key" as const,
      }),
    });
    seed.attach(peerFile);
    seed.enqueue("rebase the branch when you settle");

    const { hooks, commands, realEditors, overlays } = createLifecycleHarness(
      [{ ...DEFAULT_VIM_OPTIONS, queueDir: dir }],
      true,
    );
    const ctx = createContext("/repo");
    ctx.sessionManager = {
      getSessionId: () => "sess_self",
      getSessionName: () => "self",
      getSessionFile: () => join(dir, "self.jsonl"),
      getCwd: () => "/repo",
    };
    hooks.get("session_start")?.({}, ctx);
    const factory = ctx.ui.setCalls[0]!;
    factory({}, {}, {});
    hooks.get("agent_start")?.({}, ctx);
    await commands.get("vimmode")?.handler("queue on", ctx);

    const editor = realEditors[0]!;
    for (const key of ["n", "e", "x", "t"]) editor.handleInput(key);
    editor.handleInput("\r");
    editor.handleInput("\x1b");
    expect(overlays).toHaveLength(0);

    // gj opens the manager, and the store behind it is what the manager shows.
    for (const key of ["g", "j"]) editor.handleInput(key);
    expect(overlays).toHaveLength(1);
    const manager = overlays[0] as ManagerComponent;
    const own = manager.render(100).join("\n");
    expect(own).toContain("QUEUE · 1 pending");
    expect(own).toContain("next");
    expect(own).toContain("0s");
    expect(own).toContain("prompt");

    // ] steps to the peer: its rows read as theirs, and its Enter is gone.
    manager.handleInput("]");
    const peer = manager.render(100).join("\n");
    expect(peer).toContain("peer (peer)");
    expect(peer).toContain("rebase the branch when you settle");
    expect(peer).toContain("from peer");
    expect(peer).not.toContain("Enter send now");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
