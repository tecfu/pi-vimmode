# v0.9.0

## What's new

- Added manual `:changelog` display of packaged current-version release notes in the existing read-only popup, with semantic Markdown rendering, width-safe prose wrapping, preserved code indentation, rendered-row scrolling, and explicit unavailable fallback.

- Added trusted JavaScript configuration via `~/.pi/agent/pi-vimmode.config.js`. Configure presets, leader, cursor mode, UI, macros, marks, search, Ex command, prompt structures/transforms, action presets, prompt/insert actions, replay mappings, and scoped unmaps with a small `vim` API. Configuration writes are validated and staged atomically; defaults, global JSON, JavaScript, and project JSON compile into one immutable scoped plan before activation. Project JSON remains final authority, and failed config files leave existing settings unchanged.

```js
/** @type {import("./npm/node_modules/pi-vimmode/config").VimConfig} */
export default (vim) => {
  vim.g.mapleader = " ";
  vim.keymap.set("n", "<leader>q", vim.prompt.quote());
  vim.keymap.set("n", "zq", null);
};
```

- Added declaration-only JavaScript/TypeScript definitions for trusted config through `pi-vimmode/config`. `VimConfig` types synchronous or asynchronous root exports, while `VimConfigApi` types imported helpers and presets. Because the global config lives outside Pi's npm directory, use the exact relative JSDoc import shown above for editor completion and type checking. No runtime config helper or module is added.

- Added scoped action-keymap descriptors for trusted JavaScript. `vim.keymap.set` accepts finite actions in normal, visual, insert, or operator-pending scopes; supports compatibility mode aliases, scoped `unmap`, deterministic conflict resolution, protected-shortcut overrides, and bounded replay mappings. Project settings remain final authority.

- Added configurable Vim leader mappings. Set `piVimMode.leader` in JSON or `vim.g.mapleader` in trusted JavaScript, then use `<leader>` at the start of mapping keys. Project settings can override or clear inherited leaders.

```json
{
  "piVimMode": {
    "leader": " ",
    "keymap": {
      "commands": {
        "visualBlock": ["<leader>v"]
      }
    }
  }
}
```

- Added `piVimMode.ui.status.position` to place the complete editor-border status group on the left or right side of the editor. [#21](https://github.com/pekochan069/pi-vimmode/pull/21) [@alanpog](https://github.com/alanpog)

```json
{
  "piVimMode": {
    "ui": {
      "status": {
        "position": "right"
      }
    }
  }
}
```

- Added configurable EasyMotion-style character jumps. Bind the `easymotion` command, enter a target character, then press one of up to 52 case-insensitive labels to jump across the prompt. Set `piVimMode.easymotion.labelColor` to customize the ANSI label color. [#49](https://github.com/pekochan069/pi-vimmode/pull/49) [@tecfu](https://github.com/tecfu)

```json
{
  "piVimMode": {
    "keymap": {
      "commands": {
        "easymotion": ["<leader><leader>"]
      }
    },
    "easymotion": {
      "labelColor": "\u001b[31m"
    }
  }
}
```

- Added prompt queue mode. Toggle it with `/vimmode queue` or `gz`; while Pi is running a turn, `Enter` queues the prompt as a Pi follow-up instead of steering. The status border shows `QUEUE` (with a count while prompts wait), and `:queue` or `gj` opens the manager to view, delete/restore, reorder, edit, and immediately send queued prompts with provenance.

- Added the durable, shared prompt queue store (`~/.pi/agent/queues`, configurable with `piVimMode.queueDir`). Queue files are atomically written with one live writer per session, record creator/time/provenance, survive session resume/fork adoption, support peer-session browsing and posted peer operations, checkpoints in `archive/`, retention (`piVimMode.queue.ttlHours`), and `piVimMode.queue.peerTrust`. The agent can inspect and mutate the same queue through the `queue` tool (`list`, `enqueue`, `edit`, `delete`, `restore`, `release`, `move`, `deliver_now`, `checkpoint`, `list_checkpoints`, `restore_checkpoint`, `sessions`, `inspect`).

- Added session-scoped branching prompt undo history. Repeated `u` walks earlier edits (including prompts already submitted), insert-mode typing groups into one edit, `Ctrl-r` redoes on the current branch, and `g-`/`g+` step across branches. History persists alongside the Pi session file as `*.vim-undo.json` across submissions, restarts, and resumes.

- Added default `Space a` and `Space ;` motion bindings for line start and line end.

- Added `Ctrl-W` window switching and a transcript window (`CHAT`), with `Ctrl-W Ctrl-W` / `Ctrl-W w` in normal mode and the transcript window, plus insert-mode deferred handling that preserves Pi's `Ctrl-W` delete-word behavior. `gf` opens link hints from normal mode and `f` opens them from the transcript window.

- Added transcript link hints that label every visible http(s) link directly in place on both fullscreen and regular screens, using bold EasyMotion-color labels with an overlay fallback only when the renderer exposes no screen. Labels cover URLs in tool calls, URLs wrapped across rows, local file references (absolute, home, relative, Git Bash, `file://`, Markdown/OSC 8 file links) with optional line/column, and open files in the configured external editor at the line/column (including Git for Windows' `vim.exe`) or in the OS default application for non-text files.

- Added external-editor round-trips in insert mode (`Ctrl-G`) and normal mode (`v`). The prompt text and cursor location are preserved, Vim/Neovim starts at the matching line and byte column, saving/exiting copies the buffer back, and the prompt cursor follows the editor's exit position.

- Added custom JavaScript function keymap targets for normal/visual/visual-line/visual-block scopes. Handlers receive prompt or fullscreen transcript selection context and `host` helpers (`notify`, `copy`, `pasteToPrompt`, `setPromptText`, `showPopup`), and may return text replacements or side-effect results.

- Added `gd` definition lookup. In normal mode it uses the active fullscreen transcript selection; in visual modes it sends the selection to a foreground `delegate` subagent via `pi-subagents`, showing the definition in a read-only popup.

- Added prompt search improvements: live highlighting while typing `/` or `?`, configurable first/last/next/previous match keys and ANSI highlight colors through `vim.search`, and corrected Vim-style search semantics for edge jumps, direction, repeat keys, and partial configuration.

- Added unprefixed yanks (`yy`, `y{motion}`, visual `y`, `:yank`) to the system clipboard and the `+` mirror, while keeping registers usable when clipboard copying fails.

- Added `/vimmode reload` and expanded `:vimmode inspect` with loaded build information (git vs npm entry, timestamp, size, and proven feature flags) so a stale install is visible.

## Changed defaults

- Normal-mode `r{char}` now replaces the character(s) under the cursor, matching Vim's default, and `Ctrl-r` is the only default redo binding. The fork's temporary `gR{char}` replace binding and `r` redo binding were removed from the default keymap.

## Bug fixes

- Fixed character-search repeats: `,` now keeps opposite original `f`, `F`, `t`, or `T` direction, and `;` now advances `t` and `T` searches.
- Fixed normal-mode `a` crossing into the next logical line when invoked at end of line, including on wrapped prompts followed by a blank line.
- Fixed EasyMotion restoring its cursor correctly across wrapped lines.
- Fixed visual-mode `j` and `k` accidentally browsing prompt history.
- Fixed prompt search navigation and highlighting: pending `Enter` completes from the cursor in the pending direction, `previousMatchKey` defaults to `shift+n` so `p` still pastes, uppercase and literal key ids resolve reliably, edge jumps are inclusive, and the search highlight stays visible on the cursor cell.
- Fixed file-link hints: anchored references (`~/`, absolute, `./`/`../`, `file://`) are labeled before the file exists; Markdown OSC 8 file links restore stripped `:line`/`#L` suffixes and no longer get duplicate labels; and path parsing works on POSIX and Git Bash paths.
- Fixed Windows portability in build info, config reference generation, and external-editor discovery.
- Fixed dev-host isolation so `node_modules/.bin/pi` no longer shadows the machine's installed Pi, and pinned the test host version. Declared `typebox` for clean installs and restored formatting, lint, typecheck, and test quality gates in CI.

## Testing

- `bun test` (1134 tests)
- `bun run check-types`
- `bun run lint`
- `bun run format:check`
- `bun run check:config-reference`
