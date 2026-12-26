// SPEC-CORE-001 "Parse a .feat file to BuiltSpec IR" — @mmmnt/feat-core.
// Hand-rolled deterministic recursive-descent parser (amendment 2026-07-16; Langium → M6 LSP).
// The corpus at corpus/ is ground truth: every exemplar parses to its .ir.json exactly.
// The response body is the IR WITHOUT loc (ADR-0013 companion ruling).

import { loadConfig } from "@mmmnt/feat-runtime";
import { readFileSync } from "node:fs";
import path from "node:path";

// ── Handler contract ─────────────────────────────────────────────────────────
export interface CapturedResponse {
  status: "OK" | "ERR";
  body: Record<string, unknown>;
}
export interface ParseInput {
  spec: string;
  config: string;
}

type ErrorCode =
  | "MISSING_PRAGMA" | "UNSUPPORTED_VERSION" | "MALFORMED_SYNTAX"
  | "UNKNOWN_SERVICE_KEY" | "UNKNOWN_COMMAND" | "UNDECLARED_SCHEMA"
  | "UNKNOWN_ACTOR" | "DUPLICATE_SCENARIO_NAME" | "TRIGGER_MISMATCH"
  | "QUERY_SIDE_EFFECT" | "INCOMPLETE_PREDICTION" | "MISSING_MINIMUM"
  | "UNKNOWN_VARIABLE" | "UNOBSERVED_SERVICE";

class ParseFailure extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public line?: number,
    public hint?: string,
  ) {
    super(message);
  }
}

export interface ConfigContext {
  serviceKeys: string[];
  commands: string[];
  actors: string[];
}

/**
 * Derive the closed-reference-space context from a feat.config.json document —
 * identical to what `parse()` computes from the config file.
 */
export function contextFromConfig(configDoc: {
  services?: Record<string, unknown>;
  response?: { commands?: Record<string, unknown>; actors?: Record<string, unknown> };
}): ConfigContext {
  return {
    serviceKeys: Object.keys(configDoc.services ?? {}),
    commands: Object.keys(configDoc.response?.commands ?? {}),
    actors: Object.keys(configDoc.response?.actors ?? {}).filter((a) => a !== "default"),
  };
}

/**
 * Text-based parse: spec source + closed-space context → the same
 * { status, body } surface as `parse()`, with no filesystem involvement.
 * Embedders (services, editors) use this; `parse()` remains the file-path CLI path.
 */
export function parseSource(source: string, ctx: ConfigContext): CapturedResponse {
  try {
    const ir = parseFeat(source, ctx);
    return { status: "OK", body: ir };
  } catch (e) {
    if (e instanceof ParseFailure) {
      const body: Record<string, unknown> = { code: e.code, message: e.message };
      if (e.line !== undefined) body.line = e.line;
      if (e.hint !== undefined) body.hint = e.hint;
      return { status: "ERR", body };
    }
    throw e;
  }
}

// ── Statement scanner: comments, logical lines (bracket-balanced), pragma ────
interface Stmt {
  text: string;
  indent: number;
  line: number;
}

function scan(source: string): Stmt[] {
  const raw = source.split(/\r?\n/);
  const stmts: Stmt[] = [];
  let buf = "";
  let bufIndent = 0;
  let bufLine = 0;
  let depth = 0;

  const scanDepth = (s: string): number => {
    let d = 0;
    let inStr = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{" || c === "[") d++;
      else if (c === "}" || c === "]") d--;
    }
    return d;
  };

  for (let i = 0; i < raw.length; i++) {
    const line = raw[i]!;
    const trimmed = line.trim();
    if (trimmed !== "" && /^[ \t]*\t/.test(line)) {
      throw new ParseFailure("MALFORMED_SYNTAX", "Tab in leading whitespace.", i + 1, "Indent with spaces only; a tab in leading whitespace is a parse error (grammar reference §1.2).");
    }
    if (depth === 0) {
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      buf = trimmed;
      bufIndent = line.length - line.trimStart().length;
      bufLine = i + 1;
      depth = scanDepth(trimmed);
    } else {
      buf += "\n" + trimmed;
      depth += scanDepth(trimmed);
    }
    if (depth <= 0) {
      stmts.push({ text: buf, indent: bufIndent, line: bufLine });
      buf = "";
      depth = 0;
    }
  }
  if (buf !== "") stmts.push({ text: buf, indent: bufIndent, line: bufLine });
  return stmts;
}

// ── Inline literal values (payloads, seed values, example cells) ─────────────
// Lenient object syntax: unquoted keys, JSON values, <placeholder> tokens.
class ValueCursor {
  pos = 0;
  constructor(public src: string) {}
  peek(): string {
    return this.src[this.pos] ?? "";
  }
  skipWs() {
    while (/[\s,]/.test(this.peek())) this.pos++;
  }
  fail(what: string): never {
    throw new ParseFailure("MALFORMED_SYNTAX", `Malformed ${what} near '${this.src.slice(this.pos, this.pos + 24)}'`);
  }
}

function parseLiteralValue(c: ValueCursor): unknown {
  c.skipWs();
  const ch = c.peek();
  if (ch === "{") return parseLiteralObject(c);
  if (ch === "[") {
    c.pos++;
    const arr: unknown[] = [];
    c.skipWs();
    while (c.peek() !== "]") {
      arr.push(parseLiteralValue(c));
      c.skipWs();
    }
    c.pos++;
    return arr;
  }
  if (ch === '"') return parseString(c);
  if (ch === "<") {
    const m = /^<([A-Za-z_][A-Za-z0-9_-]*)>/.exec(c.src.slice(c.pos));
    if (!m) c.fail("placeholder");
    c.pos += m[0].length;
    return { $placeholder: m[1] };
  }
  if (/^partial\b/.test(c.src.slice(c.pos)))
    throw new ParseFailure(
      "MALFORMED_SYNTAX",
      "'partial' is refused in data: a payload or a seed is written whole, and only a prediction is checked.",
      undefined,
      "Remove 'partial'; it marks a predicted record or response block (ADR-0038).",
    );
  const m = /^(-?\d+(?:\.\d+)?|true|false|null)/.exec(c.src.slice(c.pos));
  if (!m) c.fail("value");
  c.pos += m[0].length;
  if (m[0] === "true") return true;
  if (m[0] === "false") return false;
  if (m[0] === "null") return null;
  return Number(m[0]);
}

const ESCAPE_HINT = "Valid escapes: \\\" \\\\ \\/ \\b \\f \\n \\r \\t \\uXXXX.";
const SINGLE_ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * ADR-0040: every quoted string is a JSON string. `raw` is the text between the quotes as written; the result is
 * the decoded string. JSON's escapes are \" \\ \/ \b \f \n \r \t and \uXXXX (exactly four hex digits; a
 * surrogate pair is two escapes and decodes to one code point). Any other escape is MALFORMED_SYNTAX naming it,
 * with no line: a caller on a line adds its own.
 */
function decodeString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const e = raw[i + 1] ?? "";
    if (e in SINGLE_ESCAPES) {
      out += SINGLE_ESCAPES[e];
      i++;
    } else if (e === "u" && /^[0-9A-Fa-f]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
    } else {
      throw new ParseFailure("MALFORMED_SYNTAX", `Invalid escape '\\${e}' in a string.`, undefined, ESCAPE_HINT);
    }
  }
  return out;
}

/** A quoted string captured on a line by a regex: decoded, an invalid escape refused at that line. */
function lineString(raw: string, line: number): string {
  try {
    return decodeString(raw);
  } catch (e) {
    if (e instanceof ParseFailure) throw withLine(e, line);
    throw e;
  }
}

function parseString(c: ValueCursor): string {
  if (c.peek() !== '"') c.fail("string");
  c.pos++;
  const start = c.pos;
  while (c.peek() !== '"') {
    if (c.peek() === "") c.fail("string (unterminated)");
    if (c.peek() === "\\") c.pos++;
    c.pos++;
  }
  const raw = c.src.slice(start, c.pos);
  c.pos++;
  return decodeString(raw);
}

function parseKey(c: ValueCursor): string {
  c.skipWs();
  // ADR-0019: a key is a bare IDENT or a QUOTED STRING. Adapter/IdP
  // vocabularies are colon-namespaced (custom:displayName,
  // cognito:username, OIDC claims) — the language honors its ecosystem's
  // documented forms in payload and shape positions alike.
  let key: string;
  if (c.peek() === '"') {
    key = parseString(c);
    if (key === "") c.fail("key (empty quoted key)");
  } else {
    const m = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(c.src.slice(c.pos));
    if (!m) c.fail("key");
    c.pos += m[0].length;
    key = m[0];
  }
  c.skipWs();
  if (c.peek() !== ":") c.fail("key (expected ':')");
  c.pos++;
  return key;
}

function parseLiteralObject(c: ValueCursor): Record<string, unknown> {
  c.skipWs();
  if (c.peek() !== "{") c.fail("object");
  c.pos++;
  const out: Record<string, unknown> = {};
  c.skipWs();
  while (c.peek() !== "}") {
    if (c.peek() === "") c.fail("object (unterminated)");
    const key = parseKey(c);
    out[key] = parseLiteralValue(c);
    c.skipWs();
  }
  c.pos++;
  return out;
}

const FAULT_FORM = "fault <service> <Operation> <Fault> [{ json }] [once | times <n> | until reset | for <n>ms | for <n>s]";

// ADR-0023: `fault <service> <Operation> <Fault> [{ json }] [once | times <n> | until reset | for <n>ms | for <n>s]`.
// <Operation> is UpperCamel, <Fault> UpperCamel or UPPER_SNAKE; `times` is always present in the IR. A timed fault
// (ADR-0023 amendment "Timed faults", EXT-19) is times "reset" plus forMs, in milliseconds.
/**
 * The count that ends a fault line, read by a scan back from the end, in linear time: one or more spaces or tabs, then
 * `once`, `times <n>`, `until reset`, `for <n>ms` or `for <n>s` (spaces or tabs between the words) at the very end.
 * `start` is where the run of blanks before the count begins. It accepts exactly what the regex
 * /[ \t]+(once|times[ \t]+([1-9][0-9]*)|until[ \t]+reset|for[ \t]+([1-9][0-9]*)(ms|s))$/ did, which was quadratic in
 * a long run of blanks that no count ends (CodeQL js/polynomial-redos).
 */
function faultCountTail(t: string): { start: number; times: number | "reset"; forMs?: number } | undefined {
  const blank = (i: number) => t[i] === " " || t[i] === "\t";
  // The word ending at `end` and the start of the run of blanks before it; undefined when the word is empty or no
  // blank precedes it.
  const word = (end: number): { text: string; before: number } | undefined => {
    let s = end;
    while (s > 0 && !blank(s - 1)) s--;
    if (s === end || s === 0) return undefined;
    let b = s;
    while (b > 0 && blank(b - 1)) b--;
    return { text: t.slice(s, end), before: b };
  };
  const last = word(t.length);
  if (!last) return undefined;
  if (last.text === "once") return { start: last.before, times: 1 };
  const prev = () => word(last.before);
  if (last.text === "reset") {
    const w = prev();
    return w?.text === "until" ? { start: w.before, times: "reset" } : undefined;
  }
  if (/^[1-9][0-9]*$/.test(last.text)) {
    const w = prev();
    return w?.text === "times" ? { start: w.before, times: Number(last.text) } : undefined;
  }
  const timed = /^([1-9][0-9]*)(ms|s)$/.exec(last.text);
  if (timed) {
    const w = prev();
    return w?.text === "for" ? { start: w.before, times: "reset", forMs: Number(timed[1]) * (timed[2] === "s" ? 1000 : 1) } : undefined;
  }
  return undefined;
}

function parseFaultLine(t: string, line: number): Record<string, unknown> {
  let times: number | "reset" = 1;
  let forMs: number | undefined;
  let head = t;
  const tail = faultCountTail(t);
  if (tail) {
    head = t.slice(0, tail.start);
    times = tail.times;
    forMs = tail.forMs;
  }
  const m = /^fault[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+([A-Z][A-Za-z0-9]*)[ \t]+([A-Z][A-Za-z0-9]*|[A-Z][A-Z0-9_]*)(?:[ \t]+(\{[\s\S]*\}))?$/.exec(head);
  if (!m) throw new ParseFailure("MALFORMED_SYNTAX", `Malformed fault line: '${t}'.`, line, `Form: ${FAULT_FORM}`);
  const fault: Record<string, unknown> = { service: m[1], operation: m[2], fault: m[3] };
  if (m[4] !== undefined) fault.detail = parseInlinePayload(m[4]);
  fault.times = times;
  if (forMs !== undefined) fault.forMs = forMs;
  return fault;
}

function parseInlinePayload(src: string): Record<string, unknown> {
  const c = new ValueCursor(src.trim());
  const obj = parseLiteralObject(c);
  c.skipWs();
  if (c.pos < c.src.length) c.fail("payload (trailing content)");
  return obj;
}

/**
 * Every value block reachable from a prediction — the response's, each predicted record's, each
 * `contains` record's, and every block nested inside them. Used to reach matchers that carry a
 * closed-space name of their own.
 */
function valueBlocksIn(prediction: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const response = prediction.response as Record<string, unknown> | undefined;
  if (response?.valueBlock) out.push(response.valueBlock as Record<string, unknown>);
  const services = (prediction.services as Record<string, Record<string, unknown>> | undefined) ?? {};
  for (const entry of Object.values(services)) {
    for (const rec of [
      ...((entry.records as Record<string, unknown>[] | undefined) ?? []),
      ...((entry.contains as Record<string, unknown>[] | undefined) ?? []),
    ]) {
      if (rec.valueBlock) out.push(rec.valueBlock as Record<string, unknown>);
    }
  }
  return out;
}

/** Walks a value block, nested blocks included, pushing every capture reference's service key. */
function collectCaptureServices(block: Record<string, unknown>, into: string[]): void {
  for (const matcher of Object.values(block)) {
    const m = matcher as Record<string, unknown> | undefined;
    if (!m || typeof m !== "object") continue;
    if (m.matcher === "captureRef") into.push(m.service as string);
    if (m.matcher === "nested") collectCaptureServices(m.fields as Record<string, unknown>, into);
    // ADR-0027: a reference inside a negation names a service like one outside it.
    if (m.matcher === "not") collectCaptureServices({ operand: m.operand }, into);
    // ADR-0034: a reference inside a list, or inside an object in one, names a service like one outside it.
    if (m.matcher === "list") collectCaptureServices(Object.fromEntries((m.items as unknown[]).map((x, i) => [String(i), x])), into);
    if (m.matcher === "object") collectCaptureServices(m.fields as Record<string, unknown>, into);
  }
}

// ── Given steps in written order (ADR-0025) ──────────────────────────────────
// Every seed and execute line of a given is noted by kind as it is read. The IR carries the list as
// given.order only once the given holds both kinds: with one kind its array is already in written order,
// so every IR an earlier parser wrote for such a given is unchanged.
const givenSteps = new WeakMap<Record<string, unknown>, ("seed" | "execute")[]>();

function recordGivenStep(given: Record<string, unknown>, kind: "seed" | "execute"): void {
  const steps = givenSteps.get(given) ?? [];
  steps.push(kind);
  givenSteps.set(given, steps);
  if (given.seeds !== undefined && given.executes !== undefined) given.order = [...steps];
}

// ── Value blocks: field → matcher (ADR-0002/0011/0012/0013) ──────────────────
type Matcher = Record<string, unknown>;

/**
 * The negation `not <operand>` (ADR-0027). The operand is any matcher but these, each refused with the
 * spelling to use: a double negation is its operand, `not absent` is `any`, a bare `not any` can never
 * pass, and the negation of a partial block does not say which field differs.
 */
function parseNegation(c: ValueCursor): Matcher {
  const at = c.src.slice(c.pos);
  if (/^not(?:[\s,}]|$)/.test(at) && !/^not[ \t]+[^\s,}]/.test(at))
    throw new ParseFailure("MALFORMED_SYNTAX", "'not' takes a matcher, and none follows it.", undefined, "Write 'not' and one matcher on the same line: 'not \"Failed\"', 'not @when.id', 'not matching \"^tmp-\"', 'not any uuid'.");
  c.pos += /^not[ \t]+/.exec(at)![0].length;
  if (/^not(?:[\s,}]|$)/.test(c.src.slice(c.pos)))
    throw new ParseFailure("MALFORMED_SYNTAX", "'not not' is refused: a negation takes one matcher, never another negation.", undefined, "Write the operand itself: 'not not M' is 'M'.");
  if (c.peek() === "{")
    throw new ParseFailure("MALFORMED_SYNTAX", "'not { … }' is refused: the negation of a partial value block does not say which field differs.", undefined, "Negate a field inside the block instead: '{ field: not <matcher> }'.");
  const operand = parseMatcher(c);
  if (operand.matcher === "list")
    throw new ParseFailure("MALFORMED_SYNTAX", "'not [ … ]' is refused: the negation of a list that holds a matcher does not say which item differs.", undefined, "Negate a field inside an item instead: '[ { field: not <matcher> } ]'.");
  if (operand.matcher === "absent")
    throw new ParseFailure("MALFORMED_SYNTAX", "'not absent' is refused: it means a value is present, which 'any' says.", undefined, "Write 'any' for a field that must be present.");
  if (operand.matcher === "any" && operand.ofType === undefined)
    throw new ParseFailure("MALFORMED_SYNTAX", "'not any' is refused: 'any' passes on every present value, so its negation can never pass.", undefined, "Write 'absent' for a field that must not exist; 'not any <type>' negates a type check.");
  if (operand.matcher === "f32Digest")
    throw new ParseFailure("MALFORMED_SYNTAX", "'not f32 …' is refused: a negated digest passes on every other array, which pins nothing.", undefined, F32_HINT);
  return { matcher: "not", operand };
}

const F32_HINT = "Write 'f32 <dims> sha256 \"<64 lowercase hex>\"', e.g. 'embedding: f32 384 sha256 \"9c1e…\"'.";

/**
 * The f32 digest `f32 <dims> sha256 "<hex>"` (ADR-0030): a positive integer length, the word sha256 and a
 * string of 64 lowercase hexadecimal characters. Any other shape after `f32` is refused with the form.
 */
function parseF32Digest(c: ValueCursor): Matcher {
  const at = c.src.slice(c.pos);
  const head = /^f32[ \t]+([^\s,}]+)[ \t]+sha256[ \t]+/.exec(at);
  if (!head || c.src[c.pos + head[0].length] !== '"') {
    const dims = /^f32[ \t]+([^\s,}]+)/.exec(at);
    if (dims && !/^[1-9][0-9]*$/.test(dims[1]!))
      throw new ParseFailure("MALFORMED_SYNTAX", `'f32' takes a positive integer length: '${dims[1]}' is not one.`, undefined, F32_HINT);
    throw new ParseFailure("MALFORMED_SYNTAX", "'f32' takes a length, the word 'sha256' and a quoted digest.", undefined, F32_HINT);
  }
  if (!/^[1-9][0-9]*$/.test(head[1]!))
    throw new ParseFailure("MALFORMED_SYNTAX", `'f32' takes a positive integer length: '${head[1]}' is not one.`, undefined, F32_HINT);
  c.pos += head[0].length;
  const sha256 = parseString(c);
  if (!/^[0-9a-f]{64}$/.test(sha256))
    throw new ParseFailure("MALFORMED_SYNTAX", "the digest after 'sha256' must be 64 lowercase hexadecimal characters.", undefined, F32_HINT);
  return { matcher: "f32Digest", dims: Number(head[1]), sha256 };
}

function parseMatcher(c: ValueCursor): Matcher {
  c.skipWs();
  const rest = () => c.src.slice(c.pos);
  if (c.peek() === "{") return { matcher: "nested", fields: parseValueBlock(c) };
  if (c.peek() === "[") return parseListMatcher(c);
  if (/^partial\b/.test(rest()))
    throw new ParseFailure(
      "MALFORMED_SYNTAX",
      "'partial' is refused inside a value: it marks a whole record or response block, and an object in a list is exact.",
      undefined,
      "Put 'partial' after the record's schema name or the response's, before its block (ADR-0038).",
    );
  if (/^not(?:[\s,}]|$)/.test(rest())) return parseNegation(c);
  if (/^f32(?:[\s,}]|$)/.test(rest())) return parseF32Digest(c);
  let m: RegExpExecArray | null;
  if ((m = /^@when\.([A-Za-z0-9_.\-]+)/.exec(rest()))) {
    c.pos += m[0].length;
    return { matcher: "whenRef", path: m[1] };
  }
  if ((m = /^@deliver(?:\[(\d+)\])?\.([A-Za-z0-9_.\-]+)/.exec(rest()))) {
    c.pos += m[0].length;
    const out: Matcher = { matcher: "deliverRef", path: m[2] };
    if (m[1] !== undefined) out.index = Number(m[1]);
    return out;
  }
  /**
   * ADR-0028: `@given.response.<path>` / `@given[i].response.<path>` as a matcher — equals a value in the
   * response body of the given's i-th execute (index absent: the last). Matched before the capture
   * reference, so `given` is never read as a service key.
   */
  if ((m = /^@given(?:\[(\d+)\])?\.response\.([A-Za-z0-9_.\-]+)/.exec(rest()))) {
    c.pos += m[0].length;
    const out: Matcher = { matcher: "givenRef", path: m[2] };
    if (m[1] !== undefined) out.index = Number(m[1]);
    return out;
  }
  /**
   * Cross-surface capture reference: `@<service>[i].<path>` — equals a value captured on
   * ANOTHER surface in this same scenario. `@deliver` and `@when` are matched first, so the
   * service-key space can never shadow them; the key itself is checked against the configured
   * services with the rest of the closed spaces (UNKNOWN_SERVICE_KEY).
   */
  if ((m = /^@([A-Za-z][A-Za-z0-9_-]*)(?:\[(\d+)\])?\.([A-Za-z0-9_.\-]+)/.exec(rest()))) {
    c.pos += m[0].length;
    const out: Matcher = { matcher: "captureRef", service: m[1], path: m[3] };
    if (m[2] !== undefined) out.index = Number(m[2]);
    return out;
  }
  if ((m = /^any\b(?:[ \t]+(uuid|timestamp|string|number|boolean))?/.exec(rest()))) {
    c.pos += m[0].length;
    const out: Matcher = { matcher: "any" };
    if (m[1]) out.ofType = m[1];
    return out;
  }
  if ((m = /^matching[ \t]+/.exec(rest()))) {
    c.pos += m[0].length;
    if (c.peek() === "<") {
      const p = parseLiteralValue(c) as { $placeholder: string };
      return { matcher: "regex", pattern: { $placeholder: p.$placeholder } };
    }
    return { matcher: "regex", pattern: parseString(c) };
  }
  if (/^absent\b/.test(rest())) {
    c.pos += 6;
    return { matcher: "absent" };
  }
  if (c.peek() === "<") {
    const p = parseLiteralValue(c) as { $placeholder: string };
    return { matcher: "placeholder", name: p.$placeholder };
  }
  const value = parseLiteralValue(c);
  return { matcher: "literal", value };
}

/**
 * A list in matcher position (ADR-0034). Its items, and the fields of an object inside it, are read in matcher
 * position at any depth. A list that holds no matcher at any depth is recorded exactly as the literal it always
 * was (placeholders included, which stay literal data); otherwise it is { matcher: "list", items }, an object in
 * it that holds a matcher { matcher: "object", fields }, and every matcher-free item or field a literal.
 */
function parseListMatcher(c: ValueCursor): Matcher {
  return collapse(parseListItems(c));
}

function parseListItems(c: ValueCursor): Matcher {
  c.skipWs();
  c.pos++; // '['
  const items: Matcher[] = [];
  c.skipWs();
  while (c.peek() !== "]") {
    if (c.peek() === "") c.fail("list (unterminated)");
    const item = parseListPart(c);
    if (item.matcher === "absent")
      throw new ParseFailure("MALFORMED_SYNTAX", "'absent' is not a list item: an item is a value.", undefined, "Write a shorter list: a list predicts every item it holds.");
    items.push(item);
    c.skipWs();
  }
  c.pos++;
  return { matcher: "list", items };
}

/** An item of a list, or a field of an object inside one: an object, a list, or any other matcher. */
function parseListPart(c: ValueCursor): Matcher {
  c.skipWs();
  if (c.peek() === "[") return parseListItems(c);
  if (c.peek() === "{") {
    c.pos++;
    const fields: Record<string, Matcher> = {};
    c.skipWs();
    while (c.peek() !== "}") {
      if (c.peek() === "") c.fail("object (unterminated)");
      const key = parseKey(c);
      const field = parseListPart(c);
      if (field.matcher === "absent")
        throw new ParseFailure("MALFORMED_SYNTAX", "'absent' is refused inside a list: an object there is exact, so a field it does not name is already absent.", undefined, "Leave the field out.");
      fields[key] = field;
      c.skipWs();
    }
    c.pos++;
    return { matcher: "object", fields };
  }
  return parseMatcher(c);
}

/** True when a list or object read by parseListPart holds a matcher other than a literal, at any depth. */
function holdsMatcher(m: Matcher): boolean {
  if (m.matcher === "list") return (m.items as Matcher[]).some(holdsMatcher);
  if (m.matcher === "object") return Object.values(m.fields as Record<string, Matcher>).some(holdsMatcher);
  return m.matcher !== "literal" && m.matcher !== "placeholder";
}

/** The literal value of a matcher-free subtree (a placeholder is literal data, as in a literal). */
function literalOf(m: Matcher): unknown {
  if (m.matcher === "list") return (m.items as Matcher[]).map(literalOf);
  if (m.matcher === "object")
    return Object.fromEntries(Object.entries(m.fields as Record<string, Matcher>).map(([k, f]) => [k, literalOf(f)]));
  if (m.matcher === "placeholder") return { $placeholder: m.name };
  return m.value;
}

/** Every matcher-free subtree becomes a literal; a list or object that holds a matcher keeps its form. */
function collapse(m: Matcher): Matcher {
  if (m.matcher !== "list" && m.matcher !== "object") return m;
  if (!holdsMatcher(m)) return { matcher: "literal", value: literalOf(m) };
  if (m.matcher === "list") return { matcher: "list", items: (m.items as Matcher[]).map(collapse) };
  return {
    matcher: "object",
    fields: Object.fromEntries(Object.entries(m.fields as Record<string, Matcher>).map(([k, f]) => [k, collapse(f)])),
  };
}

function parseValueBlock(c: ValueCursor): Record<string, Matcher> {
  c.skipWs();
  if (c.peek() !== "{") c.fail("value block");
  c.pos++;
  const out: Record<string, Matcher> = {};
  c.skipWs();
  while (c.peek() !== "}") {
    if (c.peek() === "") c.fail("value block (unterminated)");
    const key = parseKey(c);
    const matcher = parseMatcher(c);
    // nested blocks come back as {matcher: nested, fields}; keep nested form
    out[key] = matcher;
    c.skipWs();
  }
  c.pos++;
  return out;
}

// ── Records (predictions and seeds) ──────────────────────────────────────────
interface PredictedRecord {
  type: string;
  schemaName: string;
  valueBlock?: Record<string, Matcher>;
  golden?: string;
  /** ADR-0038: the block asserts its listed fields only, on purpose; the lint then names no omitted optional property. */
  partial?: true;
}

function withLine(f: ParseFailure, line: number): ParseFailure {
  f.line ??= line;
  return f;
}
const partialBesideGolden = (): ParseFailure =>
  new ParseFailure(
    "MALFORMED_SYNTAX",
    "'partial' is refused beside 'equals fixture': a golden is compared whole.",
    undefined,
    "Use either a golden or a partial value block, not both (ADR-0038).",
  );
const partialWithoutBlock = (): ParseFailure =>
  new ParseFailure(
    "MALFORMED_SYNTAX",
    "'partial' must be followed by a value block: it says which listed fields are checked.",
    undefined,
    "Write '<Schema> partial { field: matcher, … }' (ADR-0038).",
  );
interface SeedRecord {
  type: string;
  schemaName?: string;
  values: Record<string, unknown>;
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const isIdent = (t: string): boolean => IDENT_RE.test(t);
// Record types accept dotted identifiers (ADR-0015): every dot-separated
// segment must itself be an ident — checked literally, not in the tokenizer.
const isDottedIdent = (t: string): boolean => t.split(".").every(isIdent);

function parseRecordList(src: string, mode: "predict" | "seed"): (PredictedRecord | SeedRecord)[] {
  const c = new ValueCursor(src.trim());
  c.skipWs();
  if (c.peek() !== "[") c.fail("record list");
  c.pos++;
  const out: (PredictedRecord | SeedRecord)[] = [];
  c.skipWs();
  while (c.peek() !== "]") {
    if (c.peek() === "") c.fail("record list (unterminated)");
    // Record head: `<Type> with <Schema>`. Tokenize on word chars + literal
    // dots with `with` as its own group; validity of the tokens (incl. dot
    // boundaries, ADR-0015 — `charge.succeeded with Charge`) is checked by
    // the ident predicates, not packed into the tokenizer.
    const head = /^([\w.]+)[ \t\n]+(with)[ \t\n]+(\w+)/.exec(c.src.slice(c.pos));
    if (head === null || !isDottedIdent(head[1]!) || !isIdent(head[3]!))
      throw new ParseFailure(
        "MALFORMED_SYNTAX",
        `Malformed record near '${c.src.slice(c.pos, c.pos + 24)}' (expected '<Type> with <Schema>').`,
      );
    c.pos += head[0].length;
    c.skipWs();
    if (mode === "seed") {
      if (/^partial\b/.test(c.src.slice(c.pos)))
        throw new ParseFailure(
          "MALFORMED_SYNTAX",
          "'partial' is refused on a seed: a seed is data, written whole, not a prediction.",
          undefined,
          "Remove 'partial' from the seed record (ADR-0038).",
        );
      const values = parseLiteralObject(c);
      out.push({ type: head[1]!, schemaName: head[3]!, values });
    } else {
      const rec: PredictedRecord = { type: head[1]!, schemaName: head[3]! };
      const pm = /^partial\b[ \t\n]*/.exec(c.src.slice(c.pos));
      if (pm) {
        c.pos += pm[0].length;
        if (/^equals[ \t]+fixture\b/.test(c.src.slice(c.pos))) throw partialBesideGolden();
        if (c.peek() !== "{") throw partialWithoutBlock();
        rec.partial = true;
      }
      const g = /^equals[ \t]+fixture[ \t]+/.exec(c.src.slice(c.pos));
      if (g) {
        c.pos += g[0].length;
        rec.golden = parseString(c);
        c.skipWs();
        if (/^partial\b/.test(c.src.slice(c.pos))) throw partialBesideGolden();
      } else if (c.peek() === "{") {
        rec.valueBlock = parseValueBlock(c);
      }
      out.push(rec);
    }
    c.skipWs();
  }
  c.pos++;
  return out;
}

// ── The parser ────────────────────────────────────────────────────────────────
const SPEC_TYPES = ["command", "query", "policy", "projection", "saga", "infrastructure", "integration", "scaffold"];
const STATUSES = ["draft", "agreed", "built", "verified"];
const CONTRACT_KINDS = ["input", "response", "event", "record", "error"];
// ADR-0017: the reserved source library — the ONLY nondeterminism entry, and
// it grows by ADR only. name → produced type.
// ADR-0017 sources. `now`/`iso` read the scenario clock; `iso` renders it as an ISO-8601
// instant so a fixture can be written as a timestamp string rather than epoch millis.
// `now` and `iso` accept an optional millisecond offset, which is what lets a spec express
// "an hour from now" or "an hour ago" without hard-coding a calendar date that later expires.
const SOURCE_FUNCTIONS: Record<string, string> = {
  now: "number",
  iso: "string",
  unique: "string"
};
/** Sources for which an offset argument is meaningful — `unique()` has no time axis. */
const OFFSETTABLE_SOURCES = new Set(["now", "iso"]);
const VARIABLE_TYPES = ["string", "number"];
const VAR_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Parse one variable definition: source call | number literal | string template. */
function parseVariableDefinition(src: string, line: number): Record<string, unknown> {
  let m: RegExpExecArray | null;
  if ((m = /^([A-Za-z_][A-Za-z0-9_]*)\([ \t]*(-?\d+)?[ \t]*\)$/.exec(src))) {
    const fn = m[1]!;
    if (!(fn in SOURCE_FUNCTIONS))
      throw new ParseFailure("MALFORMED_SYNTAX", `Unknown function '${fn}()'.`, line, `Reserved functions: ${Object.keys(SOURCE_FUNCTIONS).map((f) => f + "()").join(", ")} — the library grows by ADR only.`);
    if (m[2] === undefined) return { kind: "call", fn };
    if (!OFFSETTABLE_SOURCES.has(fn))
      throw new ParseFailure("MALFORMED_SYNTAX", `'${fn}()' takes no offset.`, line, `Only ${[...OFFSETTABLE_SOURCES].map((f) => f + "(ms)").join(" and ")} accept a millisecond offset — ${fn}() has no time axis.`);
    const offsetMs = Number(m[2]);
    if (!Number.isSafeInteger(offsetMs))
      throw new ParseFailure("MALFORMED_SYNTAX", `Offset '${m[2]}' is not a safe integer.`, line, "Offsets are whole milliseconds, positive for the future or negative for the past.");
    return { kind: "call", fn, offsetMs };
  }
  if (/^-?\d+(\.\d+)?$/.test(src)) return { kind: "number", value: Number(src) };
  if ((m = /^"((?:[^"\\]|\\.)*)"$/.exec(src))) {
    const raw = lineString(m[1]!, line);
    const parts: (string | { ref: string })[] = [];
    let last = 0;
    for (const r of raw.matchAll(VAR_REF)) {
      if (r.index! > last) parts.push(raw.slice(last, r.index));
      parts.push({ ref: r[1]! });
      last = r.index! + r[0].length;
    }
    if (last < raw.length) parts.push(raw.slice(last));
    return { kind: "template", parts };
  }
  throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized variable definition '${src}'.`, line, "Form: now() | now(ms) | iso() | iso(ms) | unique() | <number> | \"template with ${refs}\"");
}

/** Collect every ${ref} inside the string literals of a value tree. */
function collectVarRefs(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    for (const r of value.matchAll(VAR_REF)) into.add(r[1]!);
    return;
  }
  if (Array.isArray(value)) { for (const v of value) collectVarRefs(v, into); return; }
  if (value !== null && typeof value === "object") for (const v of Object.values(value)) collectVarRefs(v, into);
}
const DELIVER_TYPES = new Set(["projection", "policy", "saga"]);

// ── ADR-0040: one of each per scope, trailing comments ───────────────────────
// The line of the first of each once-per-scope line, kept off the IR (as givenSteps is).
const firstLines = new WeakMap<object, Map<string, number>>();

/** Note `what` on `line` in `scope`; a second one is MALFORMED_SYNTAX at the second, naming the first. */
function once(owner: object, what: string, scopeName: string, line: number, hint?: string): void {
  const lines = firstLines.get(owner) ?? new Map<string, number>();
  const first = lines.get(what);
  if (first !== undefined)
    throw new ParseFailure(
      "MALFORMED_SYNTAX",
      `A second '${what}' in ${scopeName}; the first is on line ${first}.`,
      line,
      hint ?? (scopeName === "the header" ? `Write '${what}' once, in the header.` : `Write '${what}' once per ${scopeName.replace(/^a /, "")}.`),
    );
  lines.set(what, line);
  firstLines.set(owner, lines);
}

/**
 * The index of a trailing comment in a statement: the first `#` outside a string with a space or tab before it,
 * or -1. A `#` with no blank before it is part of its token, and one inside a string is data.
 */
function trailingComment(t: string): number {
  let inStr = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "#" && i > 0 && (t[i - 1] === " " || t[i - 1] === "\t")) return i;
  }
  return -1;
}

const SCENARIO_OPENER = /^scenario([ \t]+outline)?[ \t]+"((?:[^"\\]|\\.)*)":$/;
const WHEN_LINE = /^when(?:[ \t]*\(as[ \t]+([A-Za-z0-9_-]+)\))?:[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(\{[\s\S]*\})$/;
const DELIVER_LINE = /^deliver[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(\{[\s\S]*\})[ \t]+to[ \t]+([A-Za-z_][A-Za-z0-9_]*)$/;
const CONSTRUCT_TYPED = [
  /^handler[ \t]+at[ \t]+(\S+)$/,
  /^imports[ \t]+(\S+)[ \t]+from[ \t]+(\S+)$/,
  /^register[ \t]+(\S+)[ \t]+(\S+)[ \t]+in[ \t]+(\S+)$/,
  /^emit[ \t]+to[ \t]+(\S+)$/,
  /^touches[ \t]+(\S+)$/,
  /^needs[ \t]+(\S+)$/,
];
const isSectionOpener = (t: string): boolean =>
  t === "construct:" || t === "enforce:" || t === "contract:" || t === "variables:" || SCENARIO_OPENER.test(t);
/** A given line the parser reads by its first word (ADR-0023, ADR-0029, ADR-0040). */
const isGivenKeywordLine = (t: string): boolean =>
  /^(?:execute|seed|fault)(?:[ \t(]|$)/.test(t) || /^clock[ \t]+at(?:[ \t]|$)/.test(t) || /^random[ \t]+seed(?:[ \t]|$)/.test(t);
const COMMENT_HINT = "Comments are whole-line: move '# …' to a line of its own.";

function parseFeat(source: string, ctx: ConfigContext): Record<string, unknown> {
  const stmts = scan(source);

  // 1. Version pragma (ADR-0005)
  const first = stmts[0];
  const pragma = first ? /^feat[ \t]+(\d+)\.(\d+)$/.exec(first.text) : null;
  if (!first || !pragma)
    throw new ParseFailure("MISSING_PRAGMA", "The first non-comment line must be a version pragma, e.g. 'feat 1.0'.", first?.line ?? 1, "Add 'feat 1.0' as the first line.");
  if (pragma[1] !== "1")
    throw new ParseFailure("UNSUPPORTED_VERSION", `This toolchain supports feat 1.x; the file declares feat ${pragma[1]}.${pragma[2]}.`, first.line);

  const ir: Record<string, unknown> = { featVersion: `${pragma[1]}.${pragma[2]}` };
  const identity: Record<string, unknown> = {};
  const construct: Record<string, unknown>[] = [];
  const enforce: Record<string, unknown>[] = [];
  const contract: Record<string, unknown>[] = [];
  const declaredSchemas = new Set<string>();
  const scenarios: Record<string, unknown>[] = [];
  // ADR-0040: each scenario's opener line, kept off the IR, for the scenario-level refusals.
  const scenarioOpeners = new WeakMap<Record<string, unknown>, number>();

  type Section = "none" | "construct" | "enforce" | "contract" | "variables" | "scenario";
  const variables: Record<string, unknown>[] = [];
  // ADR-0033: the services this spec observes, as written; undefined = every configured service.
  let observes: string[] | undefined;
  let section: Section = "none";
  let scenario: Record<string, unknown> | null = null;
  let scenarioPhase: "given" | "predict" | "examples" | "none" = "none";
  let exampleHeaders: string[] | null = null;

  const finishScenario = () => {
    if (scenario) scenarios.push(scenario);
    scenario = null;
    scenarioPhase = "none";
    exampleHeaders = null;
  };

  for (let i = 1; i < stmts.length; i++) {
    const s = stmts[i]!;
    const t = s.text;
    let m: RegExpExecArray | null;

    // ── ADR-0040: a trailing comment is refused on every line the parser reads by its keywords ──
    {
      const ci = trailingComment(t);
      if (ci >= 0) {
        const bare = t.slice(0, ci).trimEnd();
        const keyworded =
          isSectionOpener(bare) ||
          section === "none" ||
          section === "contract" ||
          section === "variables" ||
          (section === "construct" && CONSTRUCT_TYPED.some((r) => r.test(bare))) ||
          (section === "scenario" &&
            (scenarioPhase !== "given" ||
              bare === "given:" ||
              bare === "examples:" ||
              WHEN_LINE.test(bare) ||
              DELIVER_LINE.test(bare) ||
              /^predict[ \t]/.test(bare) ||
              isGivenKeywordLine(bare)));
        if (keyworded)
          throw new ParseFailure("MALFORMED_SYNTAX", `A comment must be on its own line: '${t}'.`, s.line, COMMENT_HINT);
      }
    }

    // ── Header (ADR-0040: read in the header only, each directive once) ──
    if (section === "none") {
      if ((m = /^spec[ \t]+(\S+)[ \t]+"((?:[^"\\]|\\.)*)"$/.exec(t))) {
        once(identity, "spec", "the header", s.line);
        identity.id = m[1];
        identity.name = lineString(m[2]!, s.line);
        continue;
      }
      if ((m = /^context[ \t]+(\S+)$/.exec(t))) { once(identity, "context", "the header", s.line); identity.context = m[1]; continue; }
      if ((m = /^aggregate[ \t]+(\S+)$/.exec(t))) { once(identity, "aggregate", "the header", s.line); identity.aggregate = m[1]; continue; }
      if ((m = /^type[ \t]+(\S+)$/.exec(t))) {
        if (!SPEC_TYPES.includes(m[1]!))
          throw new ParseFailure("MALFORMED_SYNTAX", `Unknown spec type '${m[1]}'.`, s.line, `Valid types: ${SPEC_TYPES.join(", ")}`);
        once(identity, "type", "the header", s.line);
        identity.type = m[1];
        continue;
      }
      if ((m = /^status[ \t]+(\S+)$/.exec(t))) {
        if (!STATUSES.includes(m[1]!))
          throw new ParseFailure("MALFORMED_SYNTAX", `Unknown status '${m[1]}'.`, s.line, `Valid statuses: ${STATUSES.join(", ")}`);
        once(identity, "status", "the header", s.line);
        identity.status = m[1];
        continue;
      }
    }

    // ── observes (ADR-0033): a header line naming the services this spec observes ──
    if (section === "none" && (t === "observes" || /^observes[ \t]/.test(t))) {
      const form = "Write 'observes <service>, <service>': one or more configured service keys, each once, separated by commas.";
      if (observes !== undefined)
        throw new ParseFailure("MALFORMED_SYNTAX", "'observes' is written twice.", s.line, form);
      const items = t.slice("observes".length).split(",").map((x) => x.trim());
      if (items.length === 1 && items[0] === "")
        throw new ParseFailure("MALFORMED_SYNTAX", "'observes' names no service.", s.line, form);
      if (items.some((x) => !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(x)))
        throw new ParseFailure("MALFORMED_SYNTAX", `'observes' has an empty or malformed item: '${t}'.`, s.line, form);
      const dup = items.find((x, i) => items.indexOf(x) !== i);
      if (dup !== undefined)
        throw new ParseFailure("MALFORMED_SYNTAX", `'observes' names '${dup}' twice.`, s.line, form);
      for (const key of items)
        if (!ctx.serviceKeys.includes(key))
          throw new ParseFailure("UNKNOWN_SERVICE_KEY", `Service '${key}' is not configured.`, s.line, `Configured services: ${ctx.serviceKeys.join(", ")}`);
      observes = items;
      continue;
    }

    // ── Section openers ──
    if (t === "construct:") { finishScenario(); section = "construct"; continue; }
    if (t === "enforce:") { finishScenario(); section = "enforce"; continue; }
    if (t === "contract:") { finishScenario(); section = "contract"; continue; }
    if (t === "variables:") { finishScenario(); section = "variables"; continue; }
    if ((m = SCENARIO_OPENER.exec(t))) {
      finishScenario();
      section = "scenario";
      scenario = { name: lineString(m[2]!, s.line) };
      scenarioOpeners.set(scenario, s.line);
      scenarioPhase = "none";
      continue;
    }

    // ── Section bodies ──
    if (section === "construct") {
      if ((m = /^handler[ \t]+at[ \t]+(\S+)$/.exec(t))) construct.push({ kind: "handler", path: m[1] });
      else if ((m = /^imports[ \t]+(\S+)[ \t]+from[ \t]+(\S+)$/.exec(t))) construct.push({ kind: "import", symbol: m[1], path: m[2] });
      else if ((m = /^register[ \t]+(\S+)[ \t]+(\S+)[ \t]+in[ \t]+(\S+)$/.exec(t))) construct.push({ kind: "register", registrationKind: m[1], name: m[2], path: m[3] });
      else if ((m = /^emit[ \t]+to[ \t]+(\S+)$/.exec(t))) construct.push({ kind: "emitsTo", streamPattern: m[1] });
      else if ((m = /^touches[ \t]+(\S+)$/.exec(t))) construct.push({ kind: "touches", glob: m[1] });
      else if ((m = /^needs[ \t]+(\S+)$/.exec(t))) construct.push({ kind: "needs", specId: m[1] });
      else construct.push({ kind: "custom", text: t.replace(/\n/g, " ") });
      continue;
    }

    if (section === "enforce") {
      if ((m = /^rejects[ \t]+([A-Z][A-Za-z0-9]*|[A-Z0-9_]+)[ \t]+when[ \t]+(.+)$/s.exec(t)))
        enforce.push({ kind: "rejects", rejectionId: m[1], text: m[2]!.replace(/\n/g, " ") });
      else if (/^validate[ \t]/.test(t)) enforce.push({ kind: "validate", text: t });
      else if (/^load[ \t]/.test(t)) enforce.push({ kind: "load", text: t });
      else if (/^apply[ \t]/.test(t)) enforce.push({ kind: "apply", text: t });
      else if (/^on[ \t]+success[ \t]/.test(t)) enforce.push({ kind: "onSuccess", text: t });
      else if (/^on[ \t]+rejection[ \t]/.test(t)) enforce.push({ kind: "onRejection", text: t });
      else enforce.push({ kind: "constraint", text: t.replace(/\n/g, " ") });
      continue;
    }

    if (section === "contract") {
      if ((m = /^(input|response|event|record|error)[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]+from[ \t]+"((?:[^"\\]|\\.)*)")?$/.exec(t))) {
        const entry: Record<string, unknown> = { kind: m[1], schemaName: m[2] };
        if (m[3] !== undefined) entry.from = lineString(m[3], s.line);
        contract.push(entry);
        declaredSchemas.add(m[2]!);
        continue;
      }
      if ((m = /^stream[ \t]+"((?:[^"\\]|\\.)*)"$/.exec(t))) {
        contract.push({ kind: "stream", pattern: lineString(m[1]!, s.line) });
        continue;
      }
      throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized contract line: '${t}'.`, s.line, `Contract roles: ${CONTRACT_KINDS.join(", ")}, stream`);
    }

    // ── variables: (ADR-0017) — the ONLY place expressions exist. Sources
    // (now/unique) enter nondeterminism once per case; composition is
    // definition-side template interpolation; scenarios get ${name} only.
    if (section === "variables") {
      if ((m = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*:[ \t]*(\S+)[ \t]*=[ \t]*(.+)$/.exec(t))) {
        const [, name, type, defSrc] = m as unknown as [string, string, string, string];
        if (!VARIABLE_TYPES.includes(type))
          throw new ParseFailure("MALFORMED_SYNTAX", `Unknown variable type '${type}'.`, s.line, `Variable types: ${VARIABLE_TYPES.join(", ")}`);
        const definition = parseVariableDefinition(defSrc.trim(), s.line);
        const producedType = definition.kind === "call" ? SOURCE_FUNCTIONS[definition.fn as string] : definition.kind === "number" ? "number" : "string";
        if (producedType !== type)
          throw new ParseFailure("MALFORMED_SYNTAX", `Variable '${name}' is declared ${type} but its definition produces ${producedType}.`, s.line);
        variables.push({ name, type, definition });
        continue;
      }
      throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized variables line: '${t}'.`, s.line, "Form: name: string|number = now() | unique() | <number> | \"template with ${refs}\"");
    }

    if (section === "scenario" && scenario) {
      // given:
      if (t === "given:") {
        // ADR-0040 amendment (2026-11-26): a second given: no longer merges into the first.
        once(scenario, "given:", "a scenario", s.line, "Write 'given:' once per scenario, with every precondition under it.");
        scenarioPhase = "given";
        continue;
      }

      // when [(as actor)]:
      if ((m = WHEN_LINE.exec(t))) {
        once(scenario, "when:", "a scenario", s.line);
        const when: Record<string, unknown> = { command: m[2] };
        if (m[1]) when.actor = m[1];
        when.payload = parseInlinePayload(m[3]!);
        scenario.when = when;
        scenarioPhase = "none";
        continue;
      }

      // deliver <Event> { } to <service>
      if ((m = DELIVER_LINE.exec(t))) {
        const delivers = (scenario.delivers as unknown[] | undefined) ?? [];
        delivers.push({ event: m[1], payload: parseInlinePayload(m[2]!), service: m[3] });
        scenario.delivers = delivers;
        scenarioPhase = "none";
        continue;
      }

      // predict …:
      // ADR-0022: a rejection id is UPPER_SNAKE or UpperCamel; `predict error <CODE>` stays UPPER_SNAKE.
      if (
        (m = /^predict[ \t]+(success|rejection|error)(?:[ \t]+([A-Z][A-Za-z0-9]*|[A-Z0-9_]+|<[A-Za-z_][A-Za-z0-9_-]*>))?:$/.exec(t)) &&
        (m[1] !== "error" || m[2] === undefined || /^(?:[A-Z0-9_]+|<.*>)$/.test(m[2]))
      ) {
        once(scenario, "predict", "a scenario", s.line, "Write 'predict' once per scenario: one scenario predicts one outcome.");
        const prediction: Record<string, unknown> = { type: m[1] };
        if (m[1] === "rejection" && m[2]) prediction.rejectionId = m[2];
        if (m[1] === "error" && m[2]) prediction.errorCode = m[2];
        scenario.prediction = prediction;
        scenarioPhase = "predict";
        continue;
      }
      if (/^predict[ \t]/.test(t))
        throw new ParseFailure("MALFORMED_SYNTAX", `Unknown prediction form: '${t}'.`, s.line, "Use 'predict success:', 'predict rejection <ID>:' (ID is UPPER_SNAKE or UpperCamel), or 'predict error <CODE>:' (CODE is UPPER_SNAKE)");

      // examples:
      if (t === "examples:") { scenarioPhase = "examples"; continue; }

      if (scenarioPhase === "given") {
        const given = (scenario.given as Record<string, unknown> | undefined) ?? {};
        if ((m = /^clock[ \t]+at[ \t]+"((?:[^"\\]|\\.)*)"$/.exec(t))) {
          once(given, "clock at", "a given", s.line);
          given.clock = lineString(m[1]!, s.line);
        } else if (/^random[ \t]+seed(?:[ \t]|$)/.test(t)) {
          // ADR-0029: `random seed <n>` makes the system's random source deterministic for this case.
          const sm = /^random[ \t]+seed[ \t]+(\d+)$/.exec(t);
          if (!sm || !Number.isSafeInteger(Number(sm[1])))
            throw new ParseFailure("MALFORMED_SYNTAX", `Malformed random seed: '${t}'.`, s.line, "Write 'random seed <n>', n a whole number from 0 to 9007199254740991.");
          once(given, "random seed", "a given", s.line);
          given.random = Number(sm[1]);
        } else if ((m = /^execute(?:[ \t]*\(as[ \t]+([A-Za-z0-9_-]+)\))?[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(\{[\s\S]*\})$/.exec(t))) {
          const executes = (given.executes as unknown[] | undefined) ?? [];
          const inv: Record<string, unknown> = { command: m[2] };
          if (m[1]) inv.actor = m[1];
          inv.payload = parseInlinePayload(m[3]!);
          executes.push(inv);
          given.executes = executes;
          recordGivenStep(given, "execute");
        } else if (/^fault(?:[ \t]|$)/.test(t)) {
          // ADR-0023: `fault` is reserved as the first word of a given line. A line that starts with it
          // and does not match the form is MALFORMED_SYNTAX, never freeform context.
          const faults = (given.faults as unknown[] | undefined) ?? [];
          faults.push(parseFaultLine(t, s.line));
          given.faults = faults;
        } else if ((m = /^seed[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+from[ \t]+"((?:[^"\\]|\\.)*)"$/.exec(t))) {
          const seeds = (given.seeds as unknown[] | undefined) ?? [];
          seeds.push({ service: m[1], fixture: lineString(m[2]!, s.line) });
          given.seeds = seeds;
          recordGivenStep(given, "seed");
        } else if ((m = /^seed[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(\[[\s\S]*\])$/.exec(t))) {
          const seeds = (given.seeds as unknown[] | undefined) ?? [];
          seeds.push({ service: m[1], records: parseRecordList(m[2]!, "seed") });
          given.seeds = seeds;
          recordGivenStep(given, "seed");
        } else {
          const context = (given.context as string[] | undefined) ?? [];
          context.push(t.replace(/\n/g, " "));
          given.context = context;
        }
        scenario.given = given;
        continue;
      }

      if (scenarioPhase === "predict") {
        const prediction = scenario.prediction as Record<string, unknown>;
        if ((m = /^response[ \t]+(\S+)[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]+([\s\S]+))?$/.exec(t))) {
          once(prediction, "response", "a prediction", s.line);
          const status: string | number = /^\d+$/.test(m[1]!) ? Number(m[1]) : m[1]!;
          const response: Record<string, unknown> = { status, schemaName: m[2] };
          if (m[3]) {
            let rest = m[3].trim();
            const pm = /^partial\b[ \t\n]*/.exec(rest);
            if (pm) {
              rest = rest.slice(pm[0].length);
              if (/^equals[ \t]+fixture\b/.test(rest)) throw withLine(partialBesideGolden(), s.line);
              if (!rest.startsWith("{")) throw withLine(partialWithoutBlock(), s.line);
              response.partial = true;
            }
            if (/^equals[ \t]+fixture[ \t]+"(?:[^"\\]|\\.)*"[ \t]+partial\b/.test(rest)) throw withLine(partialBesideGolden(), s.line);
            const g = /^equals[ \t]+fixture[ \t]+"((?:[^"\\]|\\.)*)"$/.exec(rest);
            if (g) response.golden = lineString(g[1]!, s.line);
            else if (rest.startsWith("{")) {
              const vc = new ValueCursor(rest);
              response.valueBlock = parseValueBlock(vc);
              vc.skipWs();
              if (vc.pos < vc.src.length)
                throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized response tail: '${vc.src.slice(vc.pos)}'.`, s.line);
            } else throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized response tail: '${rest}'.`, s.line);
          }
          prediction.response = response;
          continue;
        }
        if ((m = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]+(has|contains)[ \t]+(?:(ordered|unordered)[ \t]+)?(\[[\s\S]*\])$/.exec(t))) {
          const services = (prediction.services as Record<string, Record<string, unknown>> | undefined) ?? {};
          const entry = services[m[1]!] ?? {};
          once(
            prediction,
            `${m[1]} ${m[2]}`,
            "a prediction",
            s.line,
            `Write '${m[1]} ${m[2]}' once per prediction, with every record in one list.`,
          );
          if (m[3]) {
            // ADR-0040 amendment (2026-11-26): a service's ordering is one slot, which its has and contains lines
            // share; the second line that writes it would silently replace the first's. has and contains are each
            // written once (above), so the first one is always the other kind.
            const lines = firstLines.get(entry) ?? new Map<string, number>();
            const first = lines.get("ordering");
            if (first !== undefined)
              throw new ParseFailure(
                "MALFORMED_SYNTAX",
                `A second ordering for '${m[1]}' in a prediction ('${m[2]} ${m[3]}'); the first is on line ${first} ('${m[2] === "has" ? "contains" : "has"} ${entry.ordering}').`,
                s.line,
                `Write 'ordered' or 'unordered' once per service, on one of its lines: it orders the '${m[1]} has' records, and 'contains' does not read it.`,
              );
            lines.set("ordering", s.line);
            firstLines.set(entry, lines);
            entry.ordering = m[3];
          }
          const records = parseRecordList(m[4]!, "predict");
          if (m[2] === "has") entry.records = records;
          else entry.contains = records;
          services[m[1]!] = entry;
          prediction.services = services;
          continue;
        }
        throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized prediction line: '${t}'.`, s.line);
      }

      if (scenarioPhase === "examples") {
        if (t.startsWith("|")) {
          const cells = t.split("|").slice(1, -1).map((x) => x.trim());
          if (!exampleHeaders) {
            exampleHeaders = cells;
          } else {
            const row: Record<string, unknown> = {};
            cells.forEach((cell, idx) => {
              const key = exampleHeaders![idx];
              if (key === undefined) return;
              const c = new ValueCursor(cell);
              row[key] = parseLiteralValue(c);
            });
            const examples = (scenario.examples as unknown[] | undefined) ?? [];
            examples.push(row);
            scenario.examples = examples;
          }
          continue;
        }
        throw new ParseFailure("MALFORMED_SYNTAX", `Expected an examples table row, got '${t}'.`, s.line);
      }

      throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized scenario line: '${t}'.`, s.line);
    }

    throw new ParseFailure("MALFORMED_SYNTAX", `Unrecognized top-level line: '${t}'.`, s.line);
  }
  finishScenario();

  // ── MISSING_MINIMUM (no-escape-hatch) ──
  const headerComplete = ["id", "name", "context", "aggregate", "type", "status"].every((k) => identity[k] !== undefined);
  if (!headerComplete || construct.length === 0 || enforce.length === 0 || contract.length === 0 || scenarios.length === 0)
    throw new ParseFailure("MISSING_MINIMUM", "A spec requires a complete header, one construct directive, one enforce directive, one contract entry, and one scenario.", undefined, "See grammar reference §1.2.");

  // ── DUPLICATE_SCENARIO_NAME (ADR-0010) ──
  const seen = new Set<string>();
  for (const sc of scenarios) {
    const name = sc.name as string;
    if (seen.has(name))
      throw new ParseFailure("DUPLICATE_SCENARIO_NAME", `Scenario name '${name}' is used more than once.`, undefined, "Scenario names are failure anchors and must be unique per spec.");
    seen.add(name);
  }

  const specType = identity.type as string;
  for (const sc of scenarios) {
    const hasWhen = sc.when !== undefined;
    const hasDeliver = sc.delivers !== undefined;

    // ── TRIGGER_MISMATCH (ADR-0011) ──
    if (DELIVER_TYPES.has(specType) && hasWhen)
      throw new ParseFailure("TRIGGER_MISMATCH", `type ${specType} scenarios are triggered by 'deliver', not 'when:'.`);
    if (!DELIVER_TYPES.has(specType) && hasDeliver)
      throw new ParseFailure("TRIGGER_MISMATCH", `type ${specType} scenarios are triggered by 'when:', not 'deliver'.`);
    if (!hasWhen && !hasDeliver)
      throw new ParseFailure("MALFORMED_SYNTAX", `Scenario '${sc.name}' has no trigger.`);
    // ── ADR-0040: a scenario with no prediction is a missing minimum, at its opener ──
    if (sc.prediction === undefined)
      throw new ParseFailure(
        "MISSING_MINIMUM",
        `Scenario '${sc.name}' has no prediction.`,
        scenarioOpeners.get(sc),
        "Add 'predict success:', 'predict rejection <ID>:' or 'predict error <CODE>:' with its lines (grammar reference §1.2).",
      );

    // ── Closed spaces: commands, actors, services, schemas ──
    const invocations: Record<string, unknown>[] = [];
    if (hasWhen) invocations.push(sc.when as Record<string, unknown>);
    const given = sc.given as Record<string, unknown> | undefined;
    for (const ex of (given?.executes as Record<string, unknown>[] | undefined) ?? []) invocations.push(ex);
    for (const inv of invocations) {
      if (!ctx.commands.includes(inv.command as string))
        throw new ParseFailure("UNKNOWN_COMMAND", `Command '${inv.command}' is not configured.`, undefined, `Configured commands: ${ctx.commands.join(", ") || "(none)"}`);
      const actor = inv.actor as string | undefined;
      if (actor && actor !== "anonymous" && !ctx.actors.includes(actor))
        throw new ParseFailure("UNKNOWN_ACTOR", `Actor '${actor}' is not configured.`, undefined, `Configured actors: ${ctx.actors.join(", ") || "(none)"}`);
    }

    const serviceRefs: string[] = [];
    const prediction = sc.prediction as Record<string, unknown>;
    const services = prediction.services as Record<string, Record<string, unknown>> | undefined;
    for (const key of Object.keys(services ?? {})) serviceRefs.push(key);
    for (const seed of (given?.seeds as Record<string, unknown>[] | undefined) ?? []) serviceRefs.push(seed.service as string);
    // ADR-0036: `to response` names the response role, not a configured service, so it is neither
    // UNKNOWN_SERVICE_KEY nor UNOBSERVED_SERVICE.
    for (const del of (sc.delivers as Record<string, unknown>[] | undefined) ?? [])
      if (del.service !== "response") serviceRefs.push(del.service as string);
    for (const f of (given?.faults as Record<string, unknown>[] | undefined) ?? []) serviceRefs.push(f.service as string);
    /**
     * A cross-surface capture reference names a service too, so it joins the same closed space —
     * `@nosuchservice[0].id` is UNKNOWN_SERVICE_KEY, listing the configured ones, exactly as a
     * mistyped `seed` or `deliver` target already is. One rejection vocabulary, not two.
     */
    for (const block of valueBlocksIn(prediction)) collectCaptureServices(block, serviceRefs);
    for (const key of serviceRefs)
      if (!ctx.serviceKeys.includes(key))
        throw new ParseFailure("UNKNOWN_SERVICE_KEY", `Service '${key}' is not configured.`, undefined, `Configured services: ${ctx.serviceKeys.join(", ")}`);
    // ── UNOBSERVED_SERVICE (ADR-0033): a spec that declares observes names only the services it observes ──
    if (observes !== undefined)
      for (const key of serviceRefs)
        if (!observes.includes(key))
          throw new ParseFailure(
            "UNOBSERVED_SERVICE",
            `Scenario '${sc.name}' names service '${key}', which this spec does not observe.`,
            undefined,
            `Observed services: ${observes.join(", ")} — add '${key}' to the observes line, or remove it from the scenario.`,
          );

    const schemaRefs: string[] = [];
    const response = prediction.response as Record<string, unknown> | undefined;
    if (response) schemaRefs.push(response.schemaName as string);
    for (const entry of Object.values(services ?? {})) {
      for (const rec of [...((entry.records as PredictedRecord[] | undefined) ?? []), ...((entry.contains as PredictedRecord[] | undefined) ?? [])])
        schemaRefs.push(rec.schemaName);
    }
    for (const seed of (given?.seeds as Record<string, unknown>[] | undefined) ?? [])
      for (const rec of (seed.records as SeedRecord[] | undefined) ?? [])
        if (rec.schemaName) schemaRefs.push(rec.schemaName);
    for (const ref of schemaRefs)
      if (!declaredSchemas.has(ref))
        throw new ParseFailure("UNDECLARED_SCHEMA", `Schema '${ref}' is not declared in the contract block.`, undefined, `Declared schemas: ${[...declaredSchemas].join(", ")}`);

    // ── QUERY_SIDE_EFFECT (ADR-0011) ──
    if (specType === "query") {
      for (const [key, entry] of Object.entries(services ?? {})) {
        const records = (entry.records as unknown[] | undefined) ?? [];
        if (records.length > 0)
          throw new ParseFailure("QUERY_SIDE_EFFECT", `type query cannot predict a write on '${key}' — side-effect freedom is a language guarantee.`);
      }
    }

    // ── INCOMPLETE_PREDICTION (INV-6, query-exempt) ──
    if (specType !== "query") {
      // ADR-0033: every OBSERVED service, in config order; without observes, every configured one.
      for (const key of ctx.serviceKeys.filter((k) => observes === undefined || observes.includes(k))) {
        const entry = services?.[key];
        if (!entry || entry.records === undefined)
          throw observes === undefined
            ? new ParseFailure("INCOMPLETE_PREDICTION", `Prediction in scenario '${sc.name}' omits configured service '${key}'.`, undefined, "Every configured service must appear; 'has []' is the explicit zero-assertion.")
            : new ParseFailure("INCOMPLETE_PREDICTION", `Prediction in scenario '${sc.name}' omits observed service '${key}'.`, undefined, "Every observed service must appear; 'has []' is the explicit zero-assertion.");
      }
    }
  }

  // ── ADR-0017: variables — closed both ways, acyclic, resolvable (the scan
  // runs even with zero declarations: a stray ${ref} must fail loudly) ──
  {
    const declared = new Set<string>();
    for (const v of variables) {
      if (declared.has(v.name as string))
        throw new ParseFailure("MALFORMED_SYNTAX", `Variable '${v.name}' is declared twice.`);
      declared.add(v.name as string);
    }
    // template refs: declared + acyclic (DFS over the definition graph)
    const defOf = new Map(variables.map((v) => [v.name as string, v.definition as Record<string, unknown>]));
    const state = new Map<string, "visiting" | "done">();
    const visit = (name: string, trail: string[]) => {
      if (state.get(name) === "done") return;
      if (state.get(name) === "visiting")
        throw new ParseFailure("MALFORMED_SYNTAX", `Variable definition cycle: ${[...trail, name].join(" → ")}.`);
      state.set(name, "visiting");
      const def = defOf.get(name)!;
      if (def.kind === "template")
        for (const p of def.parts as (string | { ref: string })[]) {
          if (typeof p === "object") {
            if (!declared.has(p.ref))
              throw new ParseFailure("UNKNOWN_VARIABLE", `Variable '${name}' references undeclared '\${${p.ref}}'.`, undefined, `Declared variables: ${[...declared].join(", ") || "(none)"}`);
            visit(p.ref, [...trail, name]);
          }
        }
      state.set(name, "done");
    };
    for (const v of variables) visit(v.name as string, []);
    // scenario literals may reference declared variables only
    const used = new Set<string>();
    collectVarRefs(scenarios, used);
    for (const ref of used)
      if (!declared.has(ref))
        throw new ParseFailure("UNKNOWN_VARIABLE", `Scenario references undeclared variable '\${${ref}}'.`, undefined, `Declared variables: ${[...declared].join(", ") || "(none)"} — declare it in the variables: block.`);
  }
  if (variables.length > 0) ir.variables = variables;

  ir.identity = identity;
  if (observes !== undefined) ir.observes = observes;
  ir.construct = construct;
  ir.enforce = enforce;
  ir.contract = contract;
  ir.scenarios = scenarios;
  return ir;
}

// ── Handler ───────────────────────────────────────────────────────────────────
export async function parse(input: ParseInput): Promise<CapturedResponse> {
  const specPath = path.resolve(process.cwd(), input.spec);
  const configPath = path.resolve(process.cwd(), input.config);
  const source = readFileSync(specPath, "utf8");
  // Through loadConfig (ADR-0024), so a tier overlay's closed spaces are the merged ones.
  const loaded = await loadConfig({ path: configPath });
  if (loaded.status === "ERR") {
    const b = loaded.body as { code: string; message: string };
    throw new Error(`Configuration error [${b.code}] ${b.message}`);
  }
  const configDoc = loaded.body as {
    services?: Record<string, unknown>;
    response?: { commands?: Record<string, unknown>; actors?: Record<string, unknown> };
  };
  return parseSource(source, contextFromConfig(configDoc));
}
