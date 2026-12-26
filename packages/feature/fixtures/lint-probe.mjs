// The probe behind `LintFaultLines` (SPEC-ANL-002): run the CLI's `feat lint` on a throwaway project whose one spec has
// one scenario "s" with the input's fault lines as its given, and answer the command's verdict: exit 0 is
// OK { exit, errors }; any other exit is ERR { code, exit, errors, finding }, from the first stdout line beginning
// `error [` and the summary line's error count. The project lives under the OS temp dir, never under the repository,
// and is removed afterwards; its node_modules is a link to the repository's, so the schema adapter resolves with no
// install and no network. Test fixture, not shipped.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "../bin/run.js");
const REPO_NODE_MODULES = path.resolve(HERE, "../../../node_modules");

const CONFIG = {
  featVersion: "1.0",
  environment: "spec",
  schemas: { adapter: "@mmmnt/feat-schema-json" },
  response: { adapter: "@mmmnt/feat-adapter-handler", commands: { Ping: { module: "src/ping.mjs", export: "ping" } } },
  services: {
    store: { adapter: "@mmmnt/feat-adapter-fs", consistency: "acid", options: { scope: "store" } },
    graph: { adapter: "@mmmnt/feat-adapter-fs", consistency: "acid", options: { scope: "graph" } },
  },
  specs: { dir: "specs", pattern: "**/*.feat", contractPattern: "**/*.contract.json", outputPattern: "{name}.test.ts" },
};

const CONTRACT = {
  $schema: "https://feat.dev/schemas/contract.json",
  specId: "SPEC-LFP-001",
  schemas: {
    PingInput: { type: "object", additionalProperties: false, properties: {} },
    PingResult: { type: "object", required: ["ok"], additionalProperties: false, properties: { ok: { type: "boolean" } } },
  },
};

const spec = (faults) => `feat 1.0

spec SPEC-LFP-001 "Ping"
context Probe
aggregate Ping
type command
status draft

construct:
  handler at src/ping.mjs
  touches src/**

enforce:
  answer ok

contract:
  input PingInput
  response PingResult

scenario "s":
  given:
${faults.map((f) => `    ${f}`).join("\n")}
  when: Ping {}
  predict success:
    response OK PingResult { ok: true }
    store has []
    graph has []
`;

function run(file, args, cwd) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

export async function lintFaultLines(input) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "feat-lint-probe-"));
  try {
    symlinkSync(REPO_NODE_MODULES, path.join(dir, "node_modules"), "dir");
    mkdirSync(path.join(dir, "specs"));
    writeFileSync(path.join(dir, "feat.config.json"), JSON.stringify(CONFIG, null, 2) + "\n");
    writeFileSync(path.join(dir, "specs/s.feat"), spec(input.faults));
    writeFileSync(path.join(dir, "specs/s.contract.json"), JSON.stringify(CONTRACT, null, 2) + "\n");

    const lint = await run(process.execPath, [BIN, "lint"], dir);
    const summary = /^lint: \d+ spec\(s\), (\d+) error\(s\), \d+ warning\(s\)\.$/m.exec(lint.stdout);
    const errors = summary ? Number(summary[1]) : -1;
    if (lint.code === 0) return { status: "OK", body: { exit: lint.code, errors } };
    const finding = lint.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("error ["));
    const code = finding ? /^error \[([A-Z_]+)\]/.exec(finding)?.[1] : undefined;
    return {
      status: "ERR",
      body: { code: code ?? "UNKNOWN", exit: lint.code, errors, finding: finding ?? (lint.stdout + lint.stderr).trim() },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
