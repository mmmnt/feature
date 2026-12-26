// `feat lint` — thin caller over @mmmnt/feat-analyze lintSpec (ADR-0007 rules).
// Exit 1 only on ERROR-level findings (currently none beyond parse failures —
// the B-rules live in `feat audit`).

import { readConfigOrExit } from "../config.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Command, Flags } from "@oclif/core";
import type { BuiltSpec, FeatConfig } from "@mmmnt/feat-types";
import { parse } from "@mmmnt/feat-core";
import { lintFaultOverlap, lintNestedOpen, lintOptionalFields, lintSpec } from "@mmmnt/feat-analyze";
import { discoverSpecs, loadSchemaAdapter, resolveContract } from "../pipeline.js";

export default class Lint extends Command {
  static override description = "Lint all specs: unused declarations, style, lifecycle surfacing";

  static override flags = {
    config: Flags.string({ char: "c", description: "Path to feat.config.json", default: "feat.config.json" }),
  };

  public async run(): Promise<void> {
    const { flags } = await this.parse(Lint);
    const root = process.cwd();
    const config = await readConfigOrExit(this, root, flags.config);
    const specs = discoverSpecs(root, config.specs.dir, config.specs.exclude);
    let errors = 0;
    let warnings = 0;
    const schemaAdapter = await loadSchemaAdapter(config, root);

    for (const specAbs of specs) {
      const rel = path.relative(root, specAbs);
      const parsed = await parse({ spec: rel, config: flags.config });
      if (parsed.status === "ERR") {
        const body = parsed.body as { code: string; message: string };
        this.log(`✗ ${rel}: [${body.code}] ${body.message}`);
        errors++;
        continue;
      }
      const contractPath = specAbs.replace(/\.feat$/, ".contract.json");
      const { registry } = await resolveContract(contractPath, schemaAdapter);
      const spec = parsed.body as unknown as BuiltSpec;
      const findings = [...lintSpec(spec), ...lintOptionalFields(spec, registry), ...lintNestedOpen(spec, registry), ...lintFaultOverlap(spec)];

      if (findings.length === 0) this.log(`✓ ${rel}`);
      else {
        this.log(`• ${rel}`);
        for (const f of findings) {
          this.log(`    ${f.message}`);
          if (f.level === "warn") warnings++;
          if (f.level === "error") errors++;
        }
      }
    }
    this.log(`\nlint: ${specs.length} spec(s), ${errors} error(s), ${warnings} warning(s).`);
    if (errors > 0) this.exit(1);
  }
}
