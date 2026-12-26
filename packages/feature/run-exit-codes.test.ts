// `feat run` exits 2 when the run failed because the harness refused its configuration (README: exit 2
// is a configuration error), and the refusal's code is in the output — vitest prints only the message.
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const PKG = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(PKG, "bin/run.js");
const ROOT = path.join(PKG, "fixtures/fault");

// The CLI runs asynchronously: a nested `feat run` takes 5 s on an idle host and far longer under load, which a
// synchronous call would spend with this worker's event loop stopped, past vitest's 60 s worker RPC timeout
// ("Timeout calling onTaskUpdate", every test passed).
function cli(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile("node", [BIN, ...args], { cwd: opts.cwd, encoding: "utf8", env: opts.env ?? process.env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) resolve({ code: 0, out: stdout });
      else resolve({ code: typeof error.code === "number" ? error.code : -1, out: `${stdout ?? ""}${stderr ?? ""}` });
    });
  });
}

// The fault project is copied under the OS temp dir and generated and run there, never in this checkout: its
// generated specs/ping.test.ts written inside packages/ is a FILE_WRITTEN to every generated suite whose filesystem
// service observes packages/ (SPEC-ANL-002's LintFaultLines scenarios failed in CI on it, with this suite running
// beside them). Its node_modules links what the fixture resolves from its place in the repository: this package's
// dependencies over the repository root's, the scoped directories merged.
function nodeModulesLike(dest: string): void {
  const sources = [path.resolve(PKG, "../../node_modules"), path.join(PKG, "node_modules")]; // farthest first
  const links = new Map<string, string>(); // name in dest -> target; a nearer source overwrites a farther one
  for (const src of sources)
    for (const name of readdirSync(src)) {
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) for (const pkg of readdirSync(path.join(src, name))) links.set(`${name}/${pkg}`, path.join(src, name, pkg));
      else links.set(name, path.join(src, name));
    }
  for (const [name, target] of links) {
    mkdirSync(path.dirname(path.join(dest, name)), { recursive: true });
    symlinkSync(target, path.join(dest, name), "junction");
  }
}

const FAULT_TMP = mkdtempSync(path.join(tmpdir(), "feat-fault-"));
const FAULT_PROJECT = path.join(FAULT_TMP, "fault");
cpSync(ROOT, FAULT_PROJECT, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" && !src.endsWith(".test.ts") });
nodeModulesLike(path.join(FAULT_PROJECT, "node_modules"));

function feat(args: string[]): Promise<{ code: number; out: string }> {
  return cli(args, { cwd: FAULT_PROJECT });
}

describe("a harness configuration error during feat run", { timeout: 60_000 }, () => {
  afterAll(() => rmSync(FAULT_TMP, { recursive: true, force: true }));

  it("exits 2 and names its code (a fault the adapter does not offer)", async () => {
    expect((await feat(["generate"])).code).toBe(0);
    const r = await feat(["run"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("Configuration error (exit 2): [FAULT_UNSUPPORTED]");
  });

  it("exits 2 when createHarness itself refuses, and the suite's teardown tolerates a harness never created", async () => {
    expect((await feat(["generate"])).code).toBe(0);
    const r = await feat(["run", "--config", "feat.namespaced.config.json"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("Configuration error (exit 2): [NAMESPACE_CONFIGURED]");
    expect(r.out).not.toContain("reading 'teardown'");
  });
});

// README contract: exit 2 is a configuration error. A run with no environment to name, and `feat diff` with a
// config that cannot be loaded, are configuration errors too (founder ruling 2026-11-10), each with its [CODE].
describe("a configuration error before any work exits 2 with its code", { timeout: 60_000 }, () => {
  const TIER = path.join(PKG, "fixtures/tier");
  // an overlay does not inherit `environment`, so this config names none; the process must not either
  function featIn(args: string[], cwd = TIER, extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
    const env = { ...process.env };
    delete env.ENVIRONMENT;
    delete env.FEAT_ENVIRONMENT;
    Object.assign(env, extraEnv);
    return cli(args, { cwd, env });
  }

  it("feat run with no environment resolvable exits 2 with NO_ENVIRONMENT", async () => {
    const r = await featIn(["run", "--config", "feat.no-environment.config.json"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("[NO_ENVIRONMENT]");
  });
  it("feat report --evidence with no environment resolvable exits 2 with NO_ENVIRONMENT", async () => {
    const r = await featIn(["report", "--evidence", "--config", "feat.no-environment.config.json"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("[NO_ENVIRONMENT]");
  });
  it("feat diff with a config that does not exist exits 2 with CONFIG_NOT_FOUND", async () => {
    const r = await featIn(["diff", "specs/ping.feat", "--config", "feat.nowhere.config.json"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("[CONFIG_NOT_FOUND]");
  });
  it("feat diff with an overlay that drifts exits 2 with TIER_SPACE_MISMATCH", async () => {
    const r = await featIn(["diff", "specs/ping.feat", "--config", "feat.drifting.config.json"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("[TIER_SPACE_MISMATCH]");
  });
  it("feat diff of a spec that does not parse stays exit 1 (a validation failure)", async () => {
    const r = await featIn(["diff", "specs/no-such.feat", "--config", "feat.config.json"]);
    expect(r.code).toBe(1);
  });
  // the schema adapter is named by the config and loaded through the same door as every adapter
  for (const cmd of ["generate", "verify"]) {
    it(`feat ${cmd} exits 2 with INVALID_CONFIG when schemas.adapter cannot be resolved`, async () => {
      const r = await featIn([cmd], path.join(PKG, "fixtures/schema-bundle-missing-adapter"));
      expect(r.code).toBe(2);
      expect(r.out).toContain("[INVALID_CONFIG]");
      expect(r.out).toContain("schemas.adapter");
    });
  }

  // `feat run` generates in memory first. What fails there is told by its kind: a spec that does not parse and a
  // seed that violates its contract are validation failures (exit 1); an adapter the config cannot use is not.
  const RUN_ENV = { ENVIRONMENT: "spec" };
  it("feat run exits 2 when schemas.adapter cannot be resolved", async () => {
    const r = await featIn(["run"], path.join(PKG, "fixtures/schema-bundle-missing-adapter"), RUN_ENV);
    expect(r.code).toBe(2);
    expect(r.out).toContain("[INVALID_CONFIG]");
  });
  it("feat run stays exit 1 when a spec does not parse (a validation failure)", async () => {
    const r = await featIn(["run"], path.join(PKG, "fixtures/generation-parse-error"), RUN_ENV);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Parse failed");
  });
  it("feat run stays exit 1 when a seed violates its contract (a validation failure)", async () => {
    const r = await featIn(["run"], path.join(PKG, "fixtures/seed/bad-record"), RUN_ENV);
    expect(r.code).toBe(1);
  });
});

// SPEC-RT-010: `feat run` runs the project's own vitest and never fetches one. A project with no vitest
// installed is a configuration error before any test runs (it used to be `npx vitest`, which printed
// "npm warn exec The following package was not found and will be installed: vitest@<latest>" and fetched
// it). The project is built in the temporary directory, so no parent directory of it holds a vitest; its
// adapters link to the repository's. Stubs of npx, npm and pnpm come first on PATH and record any call.
describe("feat run in a project without vitest", { timeout: 60_000 }, () => {
  it("exits 2 with VITEST_NOT_INSTALLED, tells the user to add it, and fetches nothing", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "feat-no-vitest-"));
    try {
      const project = path.join(tmp, "app");
      mkdirSync(path.join(project, "specs"), { recursive: true });
      mkdirSync(path.join(project, "node_modules"));
      symlinkSync(path.resolve(PKG, "../../node_modules/@mmmnt"), path.join(project, "node_modules", "@mmmnt"), "junction");
      writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "app", private: true, type: "module" }));
      const fault = path.join(PKG, "fixtures/fault");
      copyFileSync(path.join(fault, "ping.mjs"), path.join(project, "ping.mjs"));
      copyFileSync(path.join(fault, "specs/ping.contract.json"), path.join(project, "specs/ping.contract.json"));
      const spec = readFileSync(path.join(fault, "specs/ping.feat"), "utf8").replace(/\n  given:\n    fault store Append Nonsense\n/, "\n").replace("    store has []", "    filesystem has []");
      writeFileSync(path.join(project, "specs/ping.feat"), spec);
      const config = JSON.parse(readFileSync(path.join(fault, "feat.config.json"), "utf8")) as Record<string, unknown>;
      config.services = { filesystem: { adapter: "@mmmnt/feat-adapter-fs", consistency: "acid", options: { scope: "specs" } } };
      writeFileSync(path.join(project, "feat.config.json"), JSON.stringify(config));
      const bin = path.join(tmp, "bin");
      const calls = path.join(tmp, "fetched");
      mkdirSync(bin);
      for (const name of ["npx", "npm", "pnpm"]) {
        writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(calls)}\nexit 0\n`);
        chmodSync(path.join(bin, name), 0o755);
      }
      const env = { ...process.env, ENVIRONMENT: "spec", PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
      const run = (args: string[]) => cli(args, { cwd: project, env });
      const g = await run(["generate"]);
      expect(g.out).toContain("generated");
      expect(g.code).toBe(0);
      const r = await run(["run"]);
      expect(r.out).toContain("Configuration error (exit 2): [VITEST_NOT_INSTALLED]");
      expect(r.out).toContain("add vitest as a dev dependency");
      expect(r.out).not.toContain("npm warn exec");
      expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").toBe("");
      expect(r.code).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
