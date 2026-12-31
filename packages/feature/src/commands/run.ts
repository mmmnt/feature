// `feat run` — execute the generated test suites (runner subprocess, GAP-D09).
// --spec filters to a single spec ID; --shard i/n runs one disjoint slice (for N isolated jobs).
// JUnit output per the config report block, suffixed per shard.

import { environmentOrExit, readConfigOrExit } from "../config.js";
import { runTimeouts, type Prepared } from "../pipeline.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Command, Flags } from "@oclif/core";
import type { FeatConfig } from "@mmmnt/feat-types";
import { plan, runTestsAsync } from "@mmmnt/feat-runner";
import { HarnessConfigurationError, variablesSidecarPath } from "@mmmnt/feat-runtime";
import { rmSync } from "node:fs";
import { generateAll } from "../pipeline.js";
import { assertRunNamespaces } from "../namespaces.js";
import { parseShard, selectShard, shardJunitPath } from "../shard.js";
import { selectSpec } from "../select-spec.js";

export default class Run extends Command {
  static override description = "Execute the generated tests with the adapter lifecycle";

  static override flags = {
    config: Flags.string({ char: "c", description: "Path to feat.config.json", default: "feat.config.json" }),
    spec: Flags.string({ description: "Run only the spec with this ID (e.g. SPEC-RT-001)" }),
    coverage: Flags.boolean({ description: "Collect coverage via the runner's coverage provider" }),
    shard: Flags.string({
      description:
        "Run slice i of n (e.g. 2/4). Each shard needs its OWN instruments — shards that share a store are not isolated."
    }),
  };

  public async run(): Promise<void> {
    const { flags } = await this.parse(Run);
    const root = process.cwd();
    const config = await readConfigOrExit(this, root, flags.config);
    // Environment must be resolvable BEFORE any work (fail fast + notify).
    environmentOrExit(this, config);
    // ADR-0017: fresh sidecar per run — staleness structurally impossible.
    rmSync(variablesSidecarPath(root, flags.config), { force: true });

    let prepared: Prepared | undefined;
    let generated: Awaited<ReturnType<typeof generateAll>>;
    try {
      generated = await generateAll(root, flags.config, { onPrepared: (p) => (prepared = p) });
    } catch (e) {
      // An adapter the config cannot use is a configuration error (exit 2); a parse or seed failure stays a validation failure (exit 1).
      if (!(e instanceof HarnessConfigurationError)) throw e;
      this.logToStderr(`ERROR ${e.message}`);
      this.exit(2);
    }
    // --spec selects the spec that declares the id, never a file that only quotes it.
    let files = (flags.spec ? selectSpec(generated, flags.spec) : generated).map((f) => ({
      specId: f.specPath,
      faults: f.faults,
      out: f.outputPath,
      content: f.content,
    }));
    if (flags.spec) {
      if (files.length === 0) {
        this.logToStderr(`ERROR no generated test found for spec '${flags.spec}'`);
        this.exit(1);
      }
    }

    let shard: ReturnType<typeof parseShard> | undefined;
    if (flags.shard) {
      try {
        shard = parseShard(flags.shard);
      } catch (e) {
        this.logToStderr(`ERROR ${(e as Error).message}`);
        this.exit(1);
      }
      const keep = new Set(selectShard(files.map((f) => f.out), shard!));
      files = files.filter((f) => keep.has(f.out));
      this.log(`shard ${shard!.index}/${shard!.total}: ${files.length} file(s)`);
      if (files.length === 0) return; // more shards than files — this slice is honestly empty
    }

    // SPEC-RT-006: every file of the run gets its own namespace; two with one value stop the run first.
    try {
      // The harness derives from the spec's path under the BASE config's directory, so the check does too.
      assertRunNamespaces(root, prepared!, files.map((f) => f.specId));
    } catch (e) {
      this.logToStderr(`ERROR ${(e as Error).message}`);
      this.exit(2);
    }

    const missing = files.filter((f) => !existsSync(f.out));
    if (missing.length > 0) {
      this.logToStderr("ERROR [NOT_GENERATED] Missing generated test files:");
      for (const m of missing) this.logToStderr(`  ${path.relative(root, m.out)}`);
      this.logToStderr('  Run "feat generate" first.');
      this.exit(1);
    }

    const junitBase = config.report?.format?.includes("junit") ? config.report.junitOutput : undefined;
    const junit = junitBase !== undefined ? shardJunitPath(junitBase, shard) : undefined;
    const runOpts: Parameters<typeof runTestsAsync>[0] = {
      files: files.map((f) => path.relative(root, f.out)),
      root,
      configPath: path.resolve(root, flags.config),
    };
    // SPEC-RT-005: files that arm an exclusive fault run last, alone (swept from the IR, never named).
    const split = plan(files.map((f) => ({ path: path.relative(root, f.out), faults: f.faults })));
    if (split.serial.length > 0) runOpts.serialFiles = split.serial;
    if (prepared) {
      const t = runTimeouts(prepared);
      runOpts.testTimeoutMs = t.testTimeoutMs;
      runOpts.hookTimeoutMs = t.hookTimeoutMs;
    }
    if (junit !== undefined) runOpts.junitOutput = junit;
    if (flags.coverage) runOpts.coverage = true;
    const result = await runTestsAsync(runOpts);
    if (result.junitPath) this.log(`junit: ${path.relative(root, result.junitPath)}`);
    if (result.configurationError) this.exit(2); // the harness refused its configuration (README: exit 2)
    if (result.exitCode !== 0) this.exit(1);
  }
}
