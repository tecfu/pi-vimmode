// Link the pinned development host (test/host) into the root node_modules.
//
// Why this exists: the extension imports the host for types and for a few value
// exports (src/vim-editor.ts), so the package must be resolvable from the repo
// root. But if the root manifest *declares* it as a dependency or a required
// peer, the package manager lays node_modules/.bin/pi in the repo root, and a
// launcher that resolves the current project's node_modules — Volta does this
// for every shim — then makes this directory choose which `pi` a developer
// runs. Declaring pi 0.77 and running pi 1.7 silently is the failure mode; it
// presents as four unrelated extension load errors, not as a version problem.
//
// So the host lives in its own manifest under test/host (one pinned version,
// greppable, used only by tests and tsc), and this script makes it importable
// from the root by symlink. Crucially it creates no .bin entry, so PATH
// resolution is untouched: `pi` in this directory stays the machine's own pi.
//
// Runs from the root `prepare` script (both bun and npm run a root prepare on
// install), and is idempotent. PI_DEV_HOST=0 skips it, for CI that installs pi
// globally instead.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostDir = path.join(root, "test", "host");
const hostManifest = path.join(hostDir, "package.json");
// Subpath-free specifiers the source imports; each is linked to the host's copy
// so exactly one version of the host tree is ever loaded.
const SPECIFIERS = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];
const BIN_NAME = "pi";

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** The version pinned in test/host/package.json (or the env override). */
function pinnedVersion() {
  if (process.env.PI_HOST_VERSION) return process.env.PI_HOST_VERSION;
  return readJson(hostManifest).devDependencies[SPECIFIERS[0]];
}

function installedHostVersion() {
  const manifest = path.join(hostDir, "node_modules", SPECIFIERS[0], "package.json");
  try {
    return readJson(manifest).version;
  } catch {
    return null;
  }
}

function installHost() {
  const want = pinnedVersion();
  const have = installedHostVersion();
  if (have === want) return { action: "cached", version: have };
  const pm = which("bun") ? "bun" : which("npm") ? "npm" : null;
  if (!pm) {
    throw new Error(
      "setup-dev-host: neither bun nor npm is on PATH, and the pinned host is not " +
        `installed under test/host/node_modules (want ${want}, found ${have ?? "nothing"}).`,
    );
  }
  const args =
    pm === "bun"
      ? ["install", "--cwd", hostDir]
      : ["install", "--prefix", hostDir, "--no-audit", "--no-fund"];
  execFileSync(pm, args, { stdio: "inherit", cwd: root });
  return { action: have ? "updated" : "installed", version: installedHostVersion() };
}

function which(cmd) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  return dirs.some((dir) => {
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Symlink `node_modules/<specifier>` at the pinned copy in test/host. */
function link(specifier) {
  const target = path.join(hostDir, "node_modules", specifier);
  if (!fs.existsSync(target)) {
    throw new Error(
      `setup-dev-host: ${specifier} is missing from the pinned host tree (${target}).`,
    );
  }
  const linkPath = path.join(root, "node_modules", specifier);
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const stats = fs.lstatSync(linkPath, { throwIfNoEntry: false });
  if (
    stats?.isSymbolicLink() &&
    path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath)) === target
  ) {
    return "already linked";
  }
  if (stats) {
    // A real install of the host in the root tree: that is the bin vector we are
    // removing, so replace it rather than keep both.
    fs.rmSync(linkPath, { recursive: true, force: true });
  }
  fs.symlinkSync(path.relative(path.dirname(linkPath), target), linkPath, "dir");
  return "linked";
}

/**
 * The one thing that must be true when this exits: this directory must not
 * offer a `pi` binary to a project-aware launcher.
 */
function assertNoRootBin() {
  const binPath = path.join(root, "node_modules", ".bin", BIN_NAME);
  const stats = fs.lstatSync(binPath, { throwIfNoEntry: false });
  if (!stats) return "no node_modules/.bin/pi";
  // Only a link into this repo's own host copies is ours to remove; anything
  // else means a dependency still declares a `pi` bin, which is a manifest bug.
  const resolved = fs.realpathSync(binPath, { encoding: "utf8" });
  if (!resolved.startsWith(hostDir) && !resolved.startsWith(path.join(root, "node_modules"))) {
    throw new Error(
      `setup-dev-host: node_modules/.bin/pi points outside this repo (${resolved}); ` +
        "a declared dependency ships a `pi` bin and will be picked up by project-aware launchers.",
    );
  }
  fs.rmSync(binPath, { force: true });
  return "removed stale node_modules/.bin/pi";
}

if (process.env.PI_DEV_HOST === "0") {
  console.log("setup-dev-host: skipped (PI_DEV_HOST=0)");
} else {
  try {
    const install = installHost();
    const notes = SPECIFIERS.map((specifier) => `${specifier}: ${link(specifier)}`);
    notes.push(assertNoRootBin());
    console.log(
      `setup-dev-host: host ${install.version} (${install.action}) for tests and type-check only; ` +
        "`pi` on PATH is unaffected. " +
        notes.join("; "),
    );
  } catch (error) {
    console.error(`setup-dev-host: ${error.message}`);
    process.exit(1);
  }
}
