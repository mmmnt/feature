// `feat run --spec <id>` runs the spec that DECLARES that id (README: "Run only the spec with this id"), never
// a file that merely quotes it. The selection used to be a text match of `(<id>)` anywhere in a generated file,
// so a spec whose comment or scenario title quoted another spec's id was pulled into that spec's run.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateAll } from "./src/pipeline.js";
import { selectSpec } from "./src/select-spec.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/schema-id");

const declared = {
  specId: "SPEC-ID-001",
  specPath: "features/a/a.feat",
  faults: [],
  outputPath: "features/a/a.test.ts",
  content: "// Source: features/a/a.feat (SPEC-ID-001)\n",
};
const quoting = {
  specId: "SPEC-ID-002",
  specPath: "features/b/b.feat",
  faults: [],
  outputPath: "features/b/b.test.ts",
  content: '// Source: features/b/b.feat (SPEC-ID-002)\nit("supersedes the account query (SPEC-ID-001)", () => {});\n',
};

describe("feat run --spec selects by the declared id", () => {
  it("a file that quotes another spec's id in a scenario title is not selected for that spec", () => {
    expect(selectSpec([declared, quoting], "SPEC-ID-001").map((f) => f.specPath)).toEqual(["features/a/a.feat"]);
  });

  it("the quoting file is still selected by its own id", () => {
    expect(selectSpec([declared, quoting], "SPEC-ID-002").map((f) => f.specPath)).toEqual(["features/b/b.feat"]);
  });

  it("an id no spec declares selects nothing, even when a file quotes it", () => {
    const quotesUnknown = { ...declared, content: `${declared.content}// see (SPEC-ID-404)\n` };
    expect(selectSpec([quotesUnknown], "SPEC-ID-404")).toEqual([]);
  });

  it("generate carries each file's declared spec id", async () => {
    const cwd = process.cwd();
    process.chdir(FIXTURE);
    try {
      const files = await generateAll(FIXTURE, "feat.config.json");
      expect(files.map((f) => [f.specPath.split(path.sep).join("/"), f.specId]).sort()).toEqual([
        ["features/a/a.feat", "SPEC-ID-001"],
        ["features/b/b.feat", "SPEC-ID-002"],
      ]);
    } finally {
      process.chdir(cwd);
    }
  });
});
