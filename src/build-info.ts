import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Which build is actually loaded. Pi loads whichever artifact its package
 * settings resolve to (a git install's root `./index.ts`, an npm install's
 * `dist/index.js`), so a stale install looks exactly like a feature that
 * does not work. Reporting the loaded entry, its timestamp, and the features
 * this module proves are present turns that into a one-command answer.
 */

export const LOADED_FEATURES = ["windows", "link-hints"] as const;

function loadedEntryPath(): string | undefined {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return undefined;
  }
}

function findPackageVersion(entry: string): { name: string; version: string } | undefined {
  let directory = dirname(entry);
  for (let depth = 0; depth < 4; depth++) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (manifest.name === "pi-vimmode" && typeof manifest.version === "string") {
        return { name: manifest.name, version: manifest.version };
      }
    } catch {
      // No manifest at this level; keep walking towards the package root.
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

function formatSize(bytes: number): string {
  return bytes >= 1024 ? `${Math.round(bytes / 1024)}KB` : `${bytes}B`;
}

/** One line naming the loaded build, safe to call from any mode. */
export function loadedBuildSummary(): string {
  const entry = loadedEntryPath();
  if (!entry) return `build: unknown entry; features=${LOADED_FEATURES.join(",")}`;
  const version = findPackageVersion(entry);
  const label = version ? `${version.name}@${version.version}` : "pi-vimmode";
  let stamp = "";
  try {
    const stats = statSync(entry);
    stamp = ` (${stats.mtime.toISOString().slice(0, 16).replace("T", " ")}, ${formatSize(stats.size)})`;
  } catch {
    // A bundled or virtual entry may have no readable stat; the path is still the answer.
  }
  return `build: ${label} from ${entry}${stamp}; features=${LOADED_FEATURES.join(",")}`;
}
