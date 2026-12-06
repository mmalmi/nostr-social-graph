import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// @ts-expect-error -- release script is a standalone .mjs entry point
import { createReleasePlan, parseArgs } from "../scripts/release-hashtree.mjs";

describe("Hashtree web app release", () => {
  it("parses default and overridden release arguments", () => {
    expect(parseArgs([])).toEqual({ help: false, dryRun: false, tree: "graph" });
    expect(parseArgs(["--", "--dry-run", "--tree", "graph-preview"])).toEqual({
      help: false,
      dryRun: true,
      tree: "graph-preview",
    });
    expect(parseArgs(["--help"])).toEqual({ help: true });
    expect(() => parseArgs(["--unknown"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--tree", "Bad_Tree"])).toThrow(/Invalid Hashtree tree label/);
  });

  it("plans test, build, and native release gate steps in order", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nsg-release-gate-"));
    try {
      const fakeGate = path.join(dir, "native-release-gate.mjs");
      writeFileSync(fakeGate, "");

      const plan = createReleasePlan(parseArgs([]), {
        IRIS_NATIVE_RELEASE_GATE: fakeGate,
        HTREE_BIN: "/usr/local/bin/htree",
      });

      expect(plan.tree).toBe("graph");
      expect(plan.steps.map((step: { id: string }) => step.id)).toEqual([
        "test",
        "build",
        "publish",
      ]);
      expect(plan.steps[1].env).toEqual({ VITE_BASE_PATH: "/" });
      expect(plan.steps[2].command).toEqual([
        process.execPath,
        fakeGate,
        "--dist",
        plan.distDir,
        "--tree",
        "graph",
        "--htree",
        "/usr/local/bin/htree",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires an installed IRIS_NATIVE_RELEASE_GATE for real releases but allows dry-run", () => {
    expect(() => createReleasePlan(parseArgs([]), {})).toThrow(/IRIS_NATIVE_RELEASE_GATE/);
    const dryPlan = createReleasePlan(parseArgs(["--dry-run"]), {});
    expect(dryPlan.steps[2].command[1]).toBe("$IRIS_NATIVE_RELEASE_GATE");
  });

  it("keeps catch-all routing in examples router/App so /htree/... paths render", () => {
    const routerSource = readFileSync(
      path.join(process.cwd(), "examples", "src", "utils", "router.ts"),
      "utf8"
    );
    const appSource = readFileSync(
      path.join(process.cwd(), "examples", "src", "App.svelte"),
      "utf8"
    );
    expect(routerSource).toContain("export function extractSelectedUser");
    expect(routerSource).toContain('if (!trimmed || trimmed.includes("/")) return undefined;');
    expect(appSource).toContain("decodeCardRoute(paramSelectedUser)");
  });
});
