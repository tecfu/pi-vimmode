import { expect, test } from "bun:test";
import { join } from "node:path";

import { LOADED_FEATURES, loadedBuildSummary } from "../src/build-info.ts";

test("names the loaded entry, its timestamp, and the proven features", () => {
  const summary = loadedBuildSummary();
  expect(summary.startsWith("build: ")).toBe(true);
  expect(summary).toContain("from ");
  expect(summary).toContain(join("src", "build-info.ts"));
  expect(summary).toContain(`features=${LOADED_FEATURES.join(",")}`);
  expect(summary).toContain("windows");
  expect(summary).toContain("link-hints");
});
