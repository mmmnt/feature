// The count that ends a fault line (ADR-0023; SPEC-CORE-001, `for <n>ms|s` from its EXT-19 amendment) is read in
// linear time. The regex it replaced, /[ \t]+(once|…|for[ \t]+([1-9][0-9]*)(ms|s))$/, retried its blank run from every
// position, so a line with a long run of tabs that no count ends took quadratic time (CodeQL js/polynomial-redos):
// 1.5 s at 40,000 tabs, about 37 s at 200,000. Invariant tier, not spec-derived: the outcomes below are the parser's
// existing ones; what is new is that they come back in bounded time.
import { describe, expect, it } from "vitest";
import { contextFromConfig, parseSource } from "./src/parse.js";

const CTX = contextFromConfig({ services: { eventStore: {} }, response: { commands: { DoThing: {} } } });

const doc = (faultLine: string) =>
  [
    "feat 1.0",
    "",
    'spec SPEC-T-001 "a fault line"',
    "context Testing",
    "aggregate Thing",
    "type command",
    "status agreed",
    "",
    "construct:",
    "  handler at handlers/thing.ts",
    "",
    "enforce:",
    "  do the thing",
    "",
    "contract:",
    "  input ThingInput",
    "  response ThingResponse",
    "",
    'scenario "a case":',
    "  given:",
    `    ${faultLine}`,
    "  when: DoThing {}",
    "  predict success:",
    "    response OK ThingResponse { ok: true }",
    "    eventStore has []",
    "",
  ].join("\n");

const TABS = "\t".repeat(200_000);
// Far above the linear scan (a few ms) and far below the quadratic regex at this length (tens of seconds).
const BOUND_MS = 2_000;

function timed(line: string): { ms: number; r: { status: string; body: Record<string, unknown> } } {
  const t0 = performance.now();
  const r = parseSource(doc(line), CTX) as unknown as { status: string; body: Record<string, unknown> };
  return { ms: performance.now() - t0, r };
}

const faultOf = (r: { body: Record<string, unknown> }) =>
  ((r.body.scenarios as Array<{ given: { faults: unknown[] } }>)[0]!.given.faults[0]) as Record<string, unknown>;

describe("a fault line's count is read in bounded time", () => {
  it("a long run of tabs that no count ends is refused as MALFORMED_SYNTAX, quickly", () => {
    const { ms, r } = timed(`fault eventStore Connection Partition${TABS}x`);
    expect(r.status).toBe("ERR");
    expect(r.body.code).toBe("MALFORMED_SYNTAX");
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("a long run of tabs before a timed count still parses, quickly", () => {
    const { ms, r } = timed(`fault eventStore Connection Partition${TABS}for${TABS}1500ms`);
    expect(r.status).toBe("OK");
    expect(faultOf(r)).toEqual({ service: "eventStore", operation: "Connection", fault: "Partition", times: "reset", forMs: 1500 });
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("a long run of tabs before `times <n>` and `until reset` parses, quickly", () => {
    for (const [count, times] of [[`times${TABS}3`, 3], [`until${TABS}reset`, "reset"], ["once", 1]] as const) {
      const { ms, r } = timed(`fault eventStore Connection Partition${TABS}${count}`);
      expect(r.status).toBe("OK");
      expect(faultOf(r).times).toBe(times);
      expect(ms).toBeLessThan(BOUND_MS);
    }
  });
});
