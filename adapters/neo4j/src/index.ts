// @mmmnt/feat-adapter-neo4j (SPEC-ADPNEO-001, -002, -006) — Neo4j as a Feat service.
//
// Neo4j Change Data Capture is an Enterprise/Aura feature, so a Community server has no change feed: the
// capture window is a SNAPSHOT of the namespace's graph taken at start and compared at peek/stop. The
// namespace is a node label, `ns_<namespace>`, that every node the system writes carries; a relationship
// belongs to the namespace when both of its nodes do. Settle is truthful on a direct bolt:// connection once
// SHOW TRANSACTIONS lists no transaction but the instrument's own; a routing URI answers false.
//
// The adapter's own (instrument) driver is connected to the product directly and never through a proxy;
// transport faults (Connection.*) are armed on a Toxiproxy proxy in front of the SYSTEM's path through
// @mmmnt/feat-fault-proxy (SPEC-FPX-001).
//
// Write.Unavailable (SPEC-ADPNEO-006, with options.writeFault) is an APOC Core before-commit trigger the adapter
// installs, conditioned on the namespace label: the server refuses every commit that writes in the namespace, and
// reads, which commit nothing, answer. Installs take hold on the server's trigger refresh, so the arm and the reset
// are decided by a probe write the server refuses, then accepts.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import neo4j from "neo4j-driver";
import type { Driver, QueryResult, Session } from "neo4j-driver";
import { createFaultProxy } from "@mmmnt/feat-fault-proxy";
import { parseSeedTransform, SeedTransform, SeedTransformError } from "@mmmnt/feat-adapter-stdio-jsonrpc";
import type { HostRegistry, SeedIdentity } from "@mmmnt/feat-adapter-stdio-jsonrpc";
import type { FaultProxy, OpenProxy } from "@mmmnt/feat-fault-proxy";
import type {
  CapturedRecord,
  FaultArm,
  FaultCount,
  FaultCatalog,
  FeatServiceAdapter,
  ReadQuery,
  SeedRecord,
} from "@mmmnt/feat-types";

export type Neo4jAdapterErrorCode =
  | "NAMESPACE_INVALID"
  | "NEO4J_UNREACHABLE"
  | "NODE_KEY_UNDECLARED"
  | "NAMESPACE_BREACH"
  | "FAULT_UNSUPPORTED"
  // SPEC-ADPNEO-006 (WF-4, WF-9): the server did not confirm the write fault's trigger within armTimeoutMs.
  | "FAULT_ARM_TIMEOUT"
  | "OPTIONS_INVALID"
  | "CREDENTIAL_FILE_UNREADABLE"
  | "SEED_RELATIONSHIP_INVALID"
  | "SEED_END_NOT_FOUND"
  // SPEC-ADPNEO-005 (ADR-0035): the seed transform and the storability of every seed.
  | "SEED_TRANSFORM_UNAVAILABLE"
  | "SEED_TRANSFORM_FAILED"
  | "SEED_TRANSFORM_NONDETERMINISTIC"
  | "SEED_VALUE_UNSTORABLE";

export class Neo4jAdapterError extends Error {
  constructor(
    readonly code: Neo4jAdapterErrorCode,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "Neo4jAdapterError";
  }
}

export interface Neo4jProxyOptions {
  /** Toxiproxy API base URL. */
  api: string;
  /** host:port of the product as Toxiproxy reaches it (it can differ from the instrument's address). */
  upstream: string;
  /** The product label of the proxy name `feat-<ns>-<name>`. Default "neo4j". */
  name?: string;
  container?: string;
  metrics?: string;
  runtime?: string;
}

/** The instrument's credentials as environment-variable names (SPEC-ADPNEO-001). */
export interface Neo4jAuthFromEnv {
  /** Name of the environment variable holding the login name. */
  username: string;
  /** Name of the environment variable holding the password. */
  password: string;
}

/** The instrument's credentials with the password in a file (SPEC-ADPNEO-003). */
export interface Neo4jAuthFromFile {
  /** The login name itself (not a secret). */
  user: string;
  /** Path of a file whose content is the password; a relative path is resolved against the working directory. */
  passwordFile: string;
}

export interface Neo4jOptions {
  uri?: string;
  /** Name of the environment variable holding the URI. */
  uriEnv?: string;
  /** Path of a file whose content is the URI (SPEC-ADPNEO-003); relative to the working directory. */
  uriFile?: string;
  /** The instrument's credentials: environment-variable names, or a literal user and a password file. Never both forms. Omit for a server without auth. */
  auth?: Neo4jAuthFromEnv | Neo4jAuthFromFile;
  /** Label -> the property that identifies a node of that label. Required for every label the system writes. */
  keys: Record<string, string>;
  settleTimeoutMs?: number;
  proxy?: Neo4jProxyOptions;
  /** SPEC-ADPNEO-005: a spec host that transforms every seed call's records before they are written. */
  seedTransform?: unknown;
  /** SPEC-ADPNEO-006: the server runs APOC Core with triggers enabled; the catalog gains Write.Unavailable. */
  writeFault?: Neo4jWriteFaultOptions;
}

export interface Neo4jWriteFaultOptions {
  /** How long the arm (and the reset) waits for the server to confirm the trigger by a probe write. Default 5000. */
  armTimeoutMs?: number;
}

interface Neo4jConfig {
  key?: string;
  namespace?: string;
  options?: Neo4jOptions;
  /** Tests give a simulated spec file its own host registry (SPEC-RPC-002); a real worker's module is its file. */
  registry?: HostRegistry;
}

type Props = Record<string, unknown>;

interface NodeState {
  label: string;
  value: unknown;
  labels: string[];
  props: Props;
}

interface RelState {
  from: string;
  to: string;
  relType: string;
  props: Props;
  count: number;
}

interface Snapshot {
  nodes: Map<string, NodeState>;
  rels: Map<string, RelState>;
}

const NAMESPACE_PATTERN = /^s[0-9a-f]{12}$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Marks the placeholder a fault leaves in the namespace; never reported. */
const FAULT_MARK = "__feat_fault";
/** Marks the probe node the write fault's arm and reset commit; never reported. */
const PROBE_MARK = "__feat_probe";
/** The code the server answers a commit an APOC trigger refused with. */
const HOOK_FAILED = "Neo.ClientError.Transaction.TransactionHookFailed";
const PROBE_POLL_MS = 20;
/** Neither the fault's placeholder nor the write fault's probe is ever reported. */
const HIDDEN = (v: string): string => `${v}.${FAULT_MARK} IS NULL AND ${v}.${PROBE_MARK} IS NULL`;
const POLL_MS = 50;
const BATCH = 1000;
const CONNECTION_FAULTS = ["Timeout", "ConnectionReset", "Partition"] as const;

const quote = (name: string): string => `\`${name.replace(/`/g, "``")}\``;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Plain JSON-comparable values: the driver's Integer, temporal and spatial types become numbers and strings. */
function plain(v: unknown): unknown {
  if (neo4j.isInt(v)) return v.inSafeRange() ? v.toNumber() : v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v !== null && typeof v === "object") {
    if (neo4j.isDate(v) || neo4j.isDateTime(v) || neo4j.isLocalDateTime(v) || neo4j.isTime(v) || neo4j.isLocalTime(v) || neo4j.isDuration(v) || neo4j.isPoint(v)) {
      return String(v);
    }
    return Object.fromEntries(Object.entries(v as Props).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}

function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Props).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * SPEC-ADPNEO-003: a file the options name by path. Relative to the working directory; exactly one trailing LF or CRLF is
 * removed and nothing else. The refusal's detail names the option, the path and the cause, never the content.
 */
function readCredentialFile(option: string, file: string): string {
  const at = path.resolve(process.cwd(), file);
  const refuse = (cause: string) =>
    new Neo4jAdapterError("CREDENTIAL_FILE_UNREADABLE", `options.${option} names ${at}, which ${cause}`);
  let content: string;
  try {
    if (statSync(at).isDirectory()) throw refuse("is a directory");
    content = readFileSync(at, "utf8");
  } catch (e) {
    if (e instanceof Neo4jAdapterError) throw e;
    const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
    if (code === "ENOENT") throw refuse("is missing");
    if (code === "EISDIR") throw refuse("is a directory");
    throw refuse(`cannot be read (${code || "unknown error"})`);
  }
  const value = content.endsWith("\r\n") ? content.slice(0, -2) : content.endsWith("\n") ? content.slice(0, -1) : content;
  if (value === "") throw refuse("is empty");
  return value;
}

/** A URI without any credentials in it, for a message. */
function redact(uri: string): string {
  return uri.replace(/\/\/[^@/]*@/, "//");
}

class Neo4jAdapter implements FeatServiceAdapter {
  readonly observes = { diff: "snapshot", state: true } as const;
  readonly faults: FaultCatalog;

  private readonly namespace: string;
  private readonly options: Neo4jOptions;
  private readonly settleTimeoutMs: number;
  private readonly tag: string;
  private driver: Driver | undefined;
  private proxy: FaultProxy | undefined;
  private opened: OpenProxy | undefined;
  private readonly key: string;
  private readonly registry: HostRegistry | undefined;
  private transformer: SeedTransform | undefined;

  private baseline: Snapshot | undefined;
  /** How the last read() found its records: "KeyedMatch" or "NamespaceScan". */
  lastReadVia: "KeyedMatch" | "NamespaceScan" | null = null;

  constructor(config: Neo4jConfig) {
    const ns = config.namespace;
    if (typeof ns !== "string" || !NAMESPACE_PATTERN.test(ns)) {
      throw new Neo4jAdapterError(
        "NAMESPACE_INVALID",
        `'${String(ns)}' does not match ${NAMESPACE_PATTERN.source}, the pattern the runner derives`,
      );
    }
    this.namespace = ns;
    this.key = config.key ?? "neo4j";
    this.registry = config.registry;
    this.options = config.options ?? ({} as Neo4jOptions); // keys is required: setup() refuses a config without it
    this.settleTimeoutMs = this.options.settleTimeoutMs ?? 5000;
    this.tag = `feat-instrument-${ns}`;

    const catalog: Record<string, Record<string, readonly FaultCount[]>> = {
      Write: { UNIQUE_CONSTRAINT_VIOLATION: ["reset"] },
    };
    // SPEC-ADPNEO-006: Write.Unavailable only with options.writeFault (WF-5).
    if (this.options.writeFault !== undefined) catalog.Write!.Unavailable = ["reset"];
    const proxy = this.options.proxy;
    if (proxy !== undefined) {
      this.proxy = createFaultProxy({
        api: proxy.api,
        product: proxy.name ?? "neo4j",
        upstream: proxy.upstream,
        namespace: ns,
        ...(proxy.container !== undefined ? { container: proxy.container } : {}),
        ...(proxy.metrics !== undefined ? { metrics: proxy.metrics } : {}),
        ...(proxy.runtime !== undefined ? { runtime: proxy.runtime } : {}),
      });
      // EXT-19: every Connection fault can be timed; the fault-proxy library heals it by its own disarm.
      catalog.Connection = Object.fromEntries(CONNECTION_FAULTS.map((f) => [f, ["reset", "for"] as const]));
    }
    this.faults = catalog;
  }

  reportedNamespace(): string {
    return this.namespace;
  }

  /** The address the system under test connects to when `options.proxy` is configured (host side of the proxy). */
  proxyListen(): string | undefined {
    return this.opened?.listen;
  }

  /** The Connection faults armed on the proxy now: empty once a timed fault has healed (EXT-19). */
  proxyArmed(): readonly string[] {
    return this.proxy?.armed() ?? [];
  }

  // ── naming ────────────────────────────────────────────────────────────────

  private get nsLabel(): string {
    return `ns_${this.namespace}`;
  }

  // ── the instrument connection ─────────────────────────────────────────────

  /** The URI and the auth token, read once: files are read here, so their refusals come before any connection. */
  private resolved: { uri: string; token: ReturnType<typeof neo4j.auth.basic> | undefined } | undefined;

  /**
   * SPEC-ADPNEO-003: one URI source when a file is named, and one form of `auth`; no file is read here. uri and uriEnv
   * together keep SPEC-ADPNEO-001's rule (the literal wins).
   */
  private optionsRule(): Neo4jAdapterError | undefined {
    const o = this.options;
    const sources = (["uri", "uriEnv", "uriFile"] as const).filter((k) => o[k] !== undefined);
    if (o.uriFile !== undefined && sources.length > 1) {
      return new Neo4jAdapterError("OPTIONS_INVALID", `the options name more than one uri source: ${sources.join(", ")}; give exactly one with uriFile`);
    }
    const w = o.writeFault as unknown;
    if (w !== undefined) {
      const ms = typeof w === "object" && w !== null && !Array.isArray(w) ? (w as { armTimeoutMs?: unknown }).armTimeoutMs : null;
      if (ms === null || (ms !== undefined && !(Number.isInteger(ms) && (ms as number) >= 1))) {
        return new Neo4jAdapterError("OPTIONS_INVALID", "options.writeFault is an object whose armTimeoutMs, when given, is an integer of at least 1");
      }
    }
    const a = o.auth as Partial<Neo4jAuthFromEnv & Neo4jAuthFromFile> | undefined;
    if (a !== undefined) {
      const env = a.username !== undefined || a.password !== undefined;
      const file = a.user !== undefined || a.passwordFile !== undefined;
      if (env && file) {
        return new Neo4jAdapterError("OPTIONS_INVALID", "options.auth mixes the variable names (username, password) with user and passwordFile; use one form");
      }
      if (file && (a.user === undefined || a.passwordFile === undefined)) {
        return new Neo4jAdapterError("OPTIONS_INVALID", "options.auth with a passwordFile needs both user and passwordFile");
      }
    }
    return undefined;
  }

  private resolve(): { uri: string; token: ReturnType<typeof neo4j.auth.basic> | undefined } {
    if (this.resolved !== undefined) return this.resolved;
    const refusal = this.optionsRule();
    if (refusal !== undefined) throw refusal;
    const o = this.options;
    const raw =
      o.uriFile !== undefined
        ? readCredentialFile("uriFile", o.uriFile)
        : (o.uri ?? (o.uriEnv !== undefined ? process.env[o.uriEnv] : undefined));
    // The file form is read here (before any connection); the variable form stays read when the driver is made (SPEC-ADPNEO-001).
    const auth = o.auth;
    const token =
      auth !== undefined && "passwordFile" in auth
        ? neo4j.auth.basic(auth.user, readCredentialFile("auth.passwordFile", auth.passwordFile))
        : undefined;
    if (raw === undefined || raw === "") {
      throw new Error("the neo4j service has no uri (or uriEnv naming a set variable, or uriFile)");
    }
    this.resolved = { uri: raw, token };
    return this.resolved;
  }

  private uri(): string {
    return this.resolve().uri;
  }

  private routing(): boolean {
    return /^neo4j(\+s|\+ssc)?:\/\//.test(this.uri());
  }

  private db(): Driver {
    if (this.driver === undefined) {
      const { uri, token: fromFile } = this.resolve();
      const auth = this.options.auth;
      let token = fromFile;
      if (auth !== undefined && !("passwordFile" in auth)) {
        const user = process.env[auth.username];
        const pass = process.env[auth.password];
        if (user === undefined || pass === undefined) {
          throw new Error(`options.auth names the variables ${auth.username} and ${auth.password}, which are not both set`);
        }
        token = neo4j.auth.basic(user, pass);
      }
      this.driver = neo4j.driver(uri, token, { connectionTimeout: 10_000, connectionAcquisitionTimeout: 15_000 });
    }
    return this.driver;
  }

  /** One auto-commit statement on a fresh session, tagged as the instrument's own transaction. */
  private async run(query: string, params: Props = {}, mode: "READ" | "WRITE" = "WRITE"): Promise<QueryResult> {
    const session: Session = this.db().session({ defaultAccessMode: mode === "READ" ? neo4j.session.READ : neo4j.session.WRITE });
    try {
      return await session.run(query, params, { metadata: { app: this.tag } });
    } finally {
      await session.close();
    }
  }

  async setup(): Promise<void> {
    // A config refusal, before any connection (SPEC-ADPNEO-001: options.keys is required, label -> key property).
    const keys: unknown = this.options.keys;
    const declared =
      typeof keys === "object" &&
      keys !== null &&
      !Array.isArray(keys) &&
      Object.values(keys).every((p) => typeof p === "string" && p !== "");
    if (!declared) {
      throw new Neo4jAdapterError(
        "OPTIONS_INVALID",
        "options.keys is required: an object mapping each label the system writes to a non-empty key property name",
      );
    }
    // SPEC-ADPNEO-005: the seed-transform host is checked and joined before any connection.
    const transform = translate(() => parseSeedTransform(this.options.seedTransform));
    if (transform !== undefined && this.transformer === undefined) {
      const t = new SeedTransform(transform, this.key, this.namespace, this.registry);
      await translateAsync(() => t.setup());
      this.transformer = t;
    }
    const uri = this.uri();
    try {
      await this.db().verifyConnectivity();
    } catch (e) {
      await this.closeDriver();
      const message = e instanceof Error ? e.message : String(e);
      throw new Neo4jAdapterError("NEO4J_UNREACHABLE", `the server at ${redact(uri)} did not answer: ${message}`);
    }
    if (this.options.writeFault !== undefined) await this.checkTriggers();
    if (this.proxy !== undefined) this.opened = await this.proxy.open();
  }

  // ── the write fault (SPEC-ADPNEO-006) ─────────────────────────────────────

  private homeDatabase: string | undefined;

  private get armTimeoutMs(): number {
    return this.options.writeFault?.armTimeoutMs ?? 5000;
  }

  private get triggerName(): string {
    return `feat_${this.namespace}_write`;
  }

  /** The database the namespace lives in: the instrument's home database. */
  private async database(): Promise<string> {
    if (this.homeDatabase === undefined) {
      const result = await this.run("CALL db.info() YIELD name RETURN name", {}, "READ");
      this.homeDatabase = String(result.records[0]?.get("name"));
    }
    return this.homeDatabase;
  }

  /** One statement against the system database, where APOC keeps its triggers. */
  private async system(query: string, params: Props = {}, mode: "READ" | "WRITE" = "WRITE"): Promise<QueryResult> {
    const session: Session = this.db().session({ database: "system", defaultAccessMode: mode === "READ" ? neo4j.session.READ : neo4j.session.WRITE });
    try {
      return await session.run(query, params, { metadata: { app: this.tag } });
    } finally {
      await session.close();
    }
  }

  /** WF-5: the server can install a trigger. apoc.trigger.show reads the system database and writes nothing. */
  private async checkTriggers(): Promise<void> {
    try {
      await this.system("CALL apoc.trigger.show($db) YIELD name RETURN count(name) AS n", { db: await this.database() }, "READ");
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
      const message = e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e);
      const why =
        code === "Neo.ClientError.Procedure.ProcedureNotFound"
          ? "apoc.trigger.show is not registered (APOC Core is not installed)"
          : /not been enabled/i.test(message)
            ? "apoc.trigger.enabled is not true on the server"
            : `apoc.trigger.show failed: ${message}`;
      await this.closeDriver();
      throw new Neo4jAdapterError("OPTIONS_INVALID", `options.writeFault needs APOC Core's triggers, and ${why}`);
    }
  }

  /** The trigger's statement: fail the commit when it writes anything in the namespace, the fault's placeholder aside. */
  private triggerStatement(): string {
    const L = quote(this.nsLabel);
    const key = JSON.stringify(this.nsLabel);
    const own = (v: string) => `${v}:${L} AND ${v}.${FAULT_MARK} IS NULL`;
    const live = (v: string) => `NOT ${v} IN $deletedNodes AND ${own(v)}`;
    return [
      `WITH [n IN $createdNodes WHERE ${own("n")}] AS created,`,
      `  [n IN coalesce($assignedLabels[${key}], []) WHERE n.${FAULT_MARK} IS NULL] AS labelled,`,
      `  coalesce($removedLabels[${key}], []) AS unlabelled,`,
      `  reduce(acc = [], k IN keys($assignedNodeProperties) | acc + [e IN $assignedNodeProperties[k] WHERE ${live("e.node")}]) AS assigned,`,
      `  reduce(acc = [], k IN keys($removedNodeProperties) | acc + [e IN $removedNodeProperties[k] WHERE ${live("e.node")}]) AS removed,`,
      `  [r IN $createdRelationships WHERE startNode(r):${L} OR endNode(r):${L}] AS linked,`,
      `  [r IN $deletedRelationships WHERE (NOT startNode(r) IN $deletedNodes AND startNode(r):${L}) OR (NOT endNode(r) IN $deletedNodes AND endNode(r):${L})] AS unlinked`,
      `CALL apoc.util.validate(size(created) + size(labelled) + size(unlabelled) + size(assigned) + size(removed) + size(linked) + size(unlinked) > 0,`,
      `  'Write.Unavailable is armed on ${this.nsLabel}: the write is refused', [0])`,
      `RETURN 0`,
    ].join("\n");
  }

  /** Commits a probe node; false when the server refused the commit by a trigger. */
  private async probeCommits(query: string): Promise<boolean> {
    try {
      await this.run(query);
      return true;
    } catch (e) {
      if (typeof e === "object" && e !== null && (e as { code?: unknown }).code === HOOK_FAILED) return false;
      throw e;
    }
  }

  private get createProbe(): string {
    return `CREATE (:${quote(this.nsLabel)} {${PROBE_MARK}: true})`;
  }

  private get deleteProbes(): string {
    return `MATCH (n:${quote(this.nsLabel)}) WHERE n.${PROBE_MARK} IS NOT NULL DETACH DELETE n`;
  }

  private async armWriteFault(): Promise<void> {
    const db = await this.database();
    await this.system("CALL apoc.trigger.install($db, $name, $statement, { phase: 'before' })", { db, name: this.triggerName, statement: this.triggerStatement() });
    // Owner ruling 15: the arm is the server's refusal of a probe write; armTimeoutMs bounds only its absence.
    const deadline = Date.now() + this.armTimeoutMs;
    for (;;) {
      if (!(await this.probeCommits(this.createProbe))) return;
      // The probe committed before the trigger took hold: delete it. A refused delete is the arm's evidence too, and
      // the probe, never reported, goes with the namespace at reset.
      if (!(await this.probeCommits(this.deleteProbes))) return;
      if (Date.now() >= deadline) break;
      await sleep(PROBE_POLL_MS);
    }
    await this.system("CALL apoc.trigger.drop($db, $name)", { db, name: this.triggerName });
    await this.probeCommits(this.deleteProbes).catch(() => false);
    throw new Neo4jAdapterError(
      "FAULT_ARM_TIMEOUT",
      `the server refused no probe write within armTimeoutMs (${this.armTimeoutMs} ms) of installing the trigger ${this.triggerName}; the trigger is removed`,
    );
  }

  /** WF-9: drop the namespace's triggers, then wait, at most armTimeoutMs, until a probe write commits. */
  private async disarmWriteFault(): Promise<void> {
    const db = await this.database();
    const listed = await this.system("CALL apoc.trigger.show($db) YIELD name RETURN name", { db }, "READ");
    const names = listed.records.map((r) => String(r.get("name"))).filter((n) => n.startsWith(`feat_${this.namespace}_`));
    for (const name of names) await this.system("CALL apoc.trigger.drop($db, $name)", { db, name });
    if (names.length === 0) return;
    const deadline = Date.now() + this.armTimeoutMs;
    for (;;) {
      if (await this.probeCommits(this.createProbe)) {
        await this.run(this.deleteProbes);
        return;
      }
      if (Date.now() >= deadline) {
        throw new Neo4jAdapterError(
          "FAULT_ARM_TIMEOUT",
          `reset: the server still refused a probe write armTimeoutMs (${this.armTimeoutMs} ms) after the trigger ${names.join(", ")} was dropped`,
        );
      }
      await sleep(PROBE_POLL_MS);
    }
  }

  private async closeDriver(): Promise<void> {
    const d = this.driver;
    this.driver = undefined;
    if (d !== undefined) await d.close().catch(() => {});
  }

  async teardown(): Promise<void> {
    this.baseline = undefined;
    const t = this.transformer;
    this.transformer = undefined;
    if (t !== undefined) await t.teardown();
    try {
      if (this.proxy !== undefined) await this.proxy.close();
    } finally {
      this.opened = undefined;
      await this.closeDriver();
    }
  }

  // ── the snapshot ──────────────────────────────────────────────────────────

  private identify(labels: string[], props: Props): { label: string; value: unknown } {
    const keys = this.options.keys ?? {};
    const label = Object.keys(keys).find((l) => labels.includes(l));
    if (label === undefined) {
      throw new Neo4jAdapterError(
        "NODE_KEY_UNDECLARED",
        `a node of the namespace carries the labels ${labels.join(", ") || "(none)"}, none of which declares a key property (options.keys)`,
      );
    }
    const value = props[keys[label] as string];
    if (value === undefined || value === null) {
      throw new Neo4jAdapterError(
        "NODE_KEY_UNDECLARED",
        `a ${label} node of the namespace has no value for its declared key property '${keys[label]}'`,
      );
    }
    return { label, value };
  }

  private nodeFrom(rawLabels: string[], rawProps: unknown): NodeState {
    const labels = rawLabels.filter((l) => l !== this.nsLabel);
    const props = plain(rawProps) as Props;
    const { label, value } = this.identify(labels, props);
    return { label, value, labels: [...labels].sort(byKey), props };
  }

  private async snapshot(): Promise<Snapshot> {
    const ns = quote(this.nsLabel);
    const session = this.db().session({ defaultAccessMode: neo4j.session.READ });
    let rows: { nodes: QueryResult; rels: QueryResult; breach: QueryResult };
    try {
      rows = await session.executeRead(
        async (tx) => ({
          nodes: await tx.run(`MATCH (n:${ns}) WHERE ${HIDDEN("n")} RETURN elementId(n) AS id, labels(n) AS labels, properties(n) AS props`),
          rels: await tx.run(
            `MATCH (a:${ns})-[r]->(b:${ns}) WHERE ${HIDDEN("a")} AND ${HIDDEN("b")} RETURN elementId(a) AS a, elementId(b) AS b, type(r) AS type, properties(r) AS props`,
          ),
          breach: await tx.run(`MATCH (a:${ns})-[r]-(b) WHERE NOT b:${ns} RETURN type(r) AS type LIMIT 1`),
        }),
        { metadata: { app: this.tag } },
      );
    } finally {
      await session.close();
    }

    const breach = rows.breach.records[0];
    if (breach !== undefined) {
      throw new Neo4jAdapterError(
        "NAMESPACE_BREACH",
        `a ${String(breach.get("type"))} relationship joins a node of the namespace and a node outside it`,
      );
    }

    const nodes = new Map<string, NodeState>();
    const identity = new Map<string, string>();
    for (const record of rows.nodes.records) {
      const node = this.nodeFrom(record.get("labels") as string[], record.get("props"));
      const key = `${node.label}:${String(node.value)}`;
      nodes.set(key, node);
      identity.set(String(record.get("id")), key);
    }
    const rels = new Map<string, RelState>();
    for (const record of rows.rels.records) {
      const from = identity.get(String(record.get("a")));
      const to = identity.get(String(record.get("b")));
      if (from === undefined || to === undefined) continue;
      const relType = String(record.get("type"));
      const key = `${from}-[${relType}]->${to}`;
      const seen = rels.get(key);
      if (seen !== undefined) seen.count += 1;
      else rels.set(key, { from, to, relType, props: plain(record.get("props")) as Props, count: 1 });
    }
    return { nodes, rels };
  }

  private nodeRecord(type: string, key: string, n: NodeState, timestamp: number): CapturedRecord {
    return { type, key, payload: { ...n.props, labels: n.labels }, timestamp };
  }

  private relRecord(type: string, key: string, r: RelState, timestamp: number): CapturedRecord {
    return { type, key, payload: { ...r.props, from: r.from, to: r.to, relType: r.relType, count: r.count }, timestamp };
  }

  private diff(before: Snapshot, after: Snapshot): CapturedRecord[] {
    const timestamp = Date.now();
    const out: CapturedRecord[] = [];
    const walk = <T>(a: Map<string, T>, b: Map<string, T>, make: (type: string, key: string, v: T) => CapturedRecord) => {
      for (const key of [...new Set([...a.keys(), ...b.keys()])].sort(byKey)) {
        const was = a.get(key);
        const is = b.get(key);
        if (was === undefined && is !== undefined) out.push(make("INSERT", key, is));
        else if (was !== undefined && is === undefined) out.push(make("REMOVE", key, was));
        else if (was !== undefined && is !== undefined && stable(was) !== stable(is)) out.push(make("MODIFY", key, is));
      }
    };
    walk(before.nodes, after.nodes, (t, k, v) => this.nodeRecord(t, k, v, timestamp));
    walk(before.rels, after.rels, (t, k, v) => this.relRecord(t, k, v, timestamp));
    return out;
  }

  // ── the window ────────────────────────────────────────────────────────────

  async startCapture(): Promise<void> {
    this.baseline = await this.snapshot();
  }

  async peekCapture(): Promise<CapturedRecord[]> {
    if (this.baseline === undefined) return [];
    return this.diff(this.baseline, await this.snapshot());
  }

  async stopCapture(): Promise<CapturedRecord[]> {
    if (this.baseline === undefined) return [];
    const before = this.baseline;
    const records = this.diff(before, await this.snapshot());
    this.baseline = undefined;
    return records;
  }

  /** True once SHOW TRANSACTIONS lists nothing but the instrument's own transactions. */
  private async quiet(): Promise<boolean> {
    const result = await this.run("SHOW TRANSACTIONS YIELD transactionId, metaData RETURN metaData", {}, "READ");
    return result.records.every((r) => {
      const meta = r.get("metaData") as { app?: unknown } | null;
      return typeof meta?.app === "string" && meta.app.startsWith("feat-instrument-");
    });
  }

  async settle(): Promise<boolean> {
    if (this.baseline === undefined) return false;
    if (this.routing()) return false;
    const deadline = Date.now() + this.settleTimeoutMs;
    try {
      for (;;) {
        if (await this.quiet()) return true;
        if (Date.now() >= deadline) return false;
        await sleep(POLL_MS);
      }
    } catch {
      return false;
    }
  }

  // ── state ─────────────────────────────────────────────────────────────────

  async read(query: ReadQuery): Promise<unknown | null> {
    const keys = this.options.keys ?? {};
    const hints = query.expect?.map((e) => {
      if (typeof e.type !== "string" || e.type === "" || e.type === "*" || e.key === undefined) return undefined;
      const entries = Object.entries(e.key);
      const prop = keys[e.type] ?? (entries.length === 1 ? entries[0]?.[0] : undefined);
      if (prop === undefined || e.key[prop] === undefined) return undefined;
      return { label: e.type, prop, value: e.key[prop] };
    });
    const timestamp = Date.now();
    if (hints !== undefined && hints.length > 0 && hints.every((h) => h !== undefined)) {
      this.lastReadVia = "KeyedMatch";
      const records: CapturedRecord[] = [];
      const ns = quote(this.nsLabel);
      for (const h of hints as { label: string; prop: string; value: unknown }[]) {
        const result = await this.run(
          `MATCH (n:${quote(h.label)}:${ns}) WHERE n.${quote(h.prop)} = $value AND ${HIDDEN("n")} RETURN labels(n) AS labels, properties(n) AS props`,
          { value: h.value },
          "READ",
        );
        for (const r of result.records) {
          const node = this.nodeFrom(r.get("labels") as string[], r.get("props"));
          records.push(this.nodeRecord(node.label, `${node.label}:${String(node.value)}`, node, timestamp));
        }
      }
      return records;
    }
    this.lastReadVia = "NamespaceScan";
    const snap = await this.snapshot();
    return [
      ...[...snap.nodes].sort(([a], [b]) => byKey(a, b)).map(([k, n]) => this.nodeRecord(n.label, k, n, timestamp)),
      ...[...snap.rels].sort(([a], [b]) => byKey(a, b)).map(([k, r]) => this.relRecord(r.relType, k, r, timestamp)),
    ];
  }

  /**
   * A seed record is a RELATIONSHIP (SPEC-ADPNEO-004) when its type is not a label with a declared key and its values carry `from`
   * and `to` as strings, each naming a namespaced node the way the diff names it, `Label:value`. Its other values are the
   * relationship's properties. Every other record is a node, as SPEC-ADPNEO-001 seeds it.
   */
  private relationshipOf(r: SeedRecord): { relType: string; from: [string, string, string]; to: [string, string, string]; props: Props } | undefined {
    const keys = this.options.keys ?? {};
    const v = (r.values ?? {}) as Props;
    if (keys[r.type] !== undefined || typeof v.from !== "string" || typeof v.to !== "string") return undefined;
    if (!IDENTIFIER.test(r.type)) {
      throw new Neo4jAdapterError("SEED_RELATIONSHIP_INVALID", `the relationship type '${r.type}' is not an identifier`);
    }
    const end = (which: "from" | "to", s: string): [string, string, string] => {
      const at = s.indexOf(":");
      const label = at < 1 ? "" : s.slice(0, at);
      const value = at < 1 ? "" : s.slice(at + 1);
      if (label === "" || value === "") {
        throw new Neo4jAdapterError("SEED_RELATIONSHIP_INVALID", `a ${r.type} seed's ${which} '${s}' is not Label:value`);
      }
      const key = keys[label];
      if (key === undefined) {
        throw new Neo4jAdapterError("SEED_RELATIONSHIP_INVALID", `a ${r.type} seed's ${which} names the label ${label}, which declares no key property (options.keys)`);
      }
      return [label, key, value];
    };
    const { from, to, ...props } = v as Props & { from: string; to: string };
    for (const reserved of ["relType", "count"]) {
      if (reserved in props) {
        throw new Neo4jAdapterError("SEED_RELATIONSHIP_INVALID", `a ${r.type} seed names '${reserved}', which the adapter reports and a seed cannot set`);
      }
    }
    return { relType: r.type, from: end("from", from), to: end("to", to), props };
  }

  /** How a seed record is named in a refusal, and what a transform must not change (SPEC-ADPNEO-005). */
  private seedIdentity(): SeedIdentity {
    const keys = this.options.keys ?? {};
    const rel = (r: SeedRecord) => keys[r.type] === undefined && typeof r.values?.from === "string" && typeof r.values?.to === "string";
    return {
      describe: (r) => (rel(r) ? `${String(r.values.from)}-[${r.type}]->${String(r.values.to)}` : `${r.type}:${String((r.values ?? {})[keys[r.type] ?? ""] ?? "?")}`),
      identity: (r) => {
        const v = (r.values ?? {}) as Props;
        return keys[r.type] !== undefined ? { [keys[r.type]!]: v[keys[r.type]!] ?? null } : { from: v.from ?? null, to: v.to ?? null };
      },
    };
  }

  /** SPEC-ADPNEO-005: every value of every record is one Neo4j can store as a property, or the call is refused. */
  private checkStorable(records: SeedRecord[]): void {
    const keys = this.options.keys ?? {};
    const id = this.seedIdentity();
    for (const r of records) {
      const v = r.values as unknown;
      if (v === null || typeof v !== "object" || Array.isArray(v)) {
        throw new Neo4jAdapterError("SEED_VALUE_UNSTORABLE", `the ${r.type} seed's values are not a map of properties: ${JSON.stringify(v)}`);
      }
      const isRel = keys[r.type] === undefined && typeof (v as Props).from === "string" && typeof (v as Props).to === "string";
      for (const [k, x] of Object.entries(v as Props)) {
        if (isRel && (k === "from" || k === "to")) continue;
        if (x === null) throw new Neo4jAdapterError("SEED_VALUE_UNSTORABLE", `${id.describe(r)} › ${k}: it is null, which Neo4j drops rather than stores; leave the property out to state it absent`);
        const why = unstorable(x);
        if (why !== undefined) throw new Neo4jAdapterError("SEED_VALUE_UNSTORABLE", `${id.describe(r)} › ${k}: ${why}, which Neo4j cannot store as a property`);
      }
    }
  }

  async seed(records: SeedRecord[]): Promise<void> {
    // SPEC-ADPNEO-005: the transform (asked twice), then storability, before anything else; nothing is written on a refusal.
    if (this.transformer !== undefined) {
      const t = this.transformer;
      records = await translateAsync(() => t.transform(records, this.seedIdentity()));
    }
    this.checkStorable(records);
    // Validate every record before anything is written, then write nodes first and relationships after them, in one
    // transaction: a relationship may name a node seeded in the same call, wherever its record stands in the list.
    const rels = records.map((r) => this.relationshipOf(r));
    const nodes = records.filter((_, i) => rels[i] === undefined);
    const ns = quote(this.nsLabel);
    const session = this.db().session({ defaultAccessMode: neo4j.session.WRITE });
    try {
      await session.executeWrite(
        async (tx) => {
          for (const r of nodes) {
            await tx.run(`CREATE (n:${quote(r.type)}:${ns}) SET n = $values`, { values: r.values });
          }
          for (const rel of rels) {
            if (rel === undefined) continue;
            const ids: string[] = [];
            for (const [label, key, value] of [rel.from, rel.to]) {
              const found = await tx.run(
                `MATCH (n:${quote(label)}:${ns}) WHERE toString(n.${quote(key)}) = $value AND ${HIDDEN("n")} RETURN elementId(n) AS id LIMIT 1`,
                { value },
              );
              const id = found.records[0]?.get("id");
              if (id === undefined) {
                throw new Neo4jAdapterError("SEED_END_NOT_FOUND", `a ${rel.relType} seed names ${label}:${value}, which is not a node of the namespace`);
              }
              ids.push(String(id));
            }
            await tx.run(
              `MATCH (a), (b) WHERE elementId(a) = $a AND elementId(b) = $b CREATE (a)-[r:${quote(rel.relType)}]->(b) SET r = $props`,
              { a: ids[0], b: ids[1], props: rel.props },
            );
          }
        },
        { metadata: { app: this.tag } },
      );
    } finally {
      await session.close();
    }
  }

  // ── faults ────────────────────────────────────────────────────────────────

  /**
   * Heal a timed Connection fault (ADR-0023 amendment "Timed faults count from the trigger's answer"; founder 2026-12-29,
   * Q1 (a)): the harness calls it forMs after the trigger answered, and it disarms the proxy. disarm() is proxy-wide,
   * which the harness's FAULT_OVERLAP refusal makes safe.
   */
  async heal(arm: FaultArm): Promise<void> {
    const entry = (this.faults[arm.operation] as Record<string, readonly string[]> | undefined)?.[arm.fault];
    if (arm.operation !== "Connection" || entry === undefined || !entry.includes("for")) {
      throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${arm.operation}.${arm.fault}' declares no for, so it has no heal`);
    }
    await this.proxy!.disarm();
  }

  async fault(arm: FaultArm): Promise<void> {
    const where = `${arm.operation}.${arm.fault}`;
    const entry = (this.faults[arm.operation] as Record<string, readonly string[]> | undefined)?.[arm.fault];
    if (entry === undefined) {
      throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${where}' is not in the catalog (${this.describeCatalog()})`);
    }
    const declared = entry.includes("for") ? "until reset and for" : "until reset";
    if (arm.times !== "reset") {
      const asked = arm.times === 1 ? "once" : `times ${arm.times}`;
      throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${where}' declares only ${declared}, not ${asked}`);
    }
    if (arm.forMs !== undefined && !entry.includes("for")) {
      throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${where}' declares only ${declared}, not for ${arm.forMs}ms`);
    }
    if (arm.operation === "Write" && arm.fault === "Unavailable") {
      if (arm.detail !== undefined && Object.keys(arm.detail).length > 0) {
        throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${where}' takes no detail`);
      }
      await this.armWriteFault();
      return;
    }
    if (arm.operation === "Connection") {
      // A timed fault is held with no deadline: the harness heals it by heal() once the trigger has answered.
      await this.proxy!.arm(arm.fault, {});
      return;
    }
    const property = arm.detail?.property;
    const value = arm.detail?.value;
    if (typeof property !== "string" || !IDENTIFIER.test(property)) {
      throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${where}' needs a detail { property, value } whose property is an identifier`);
    }
    if (value === undefined || value === null || typeof value === "object") {
      throw new Neo4jAdapterError("FAULT_UNSUPPORTED", `the fault '${where}' needs a detail { property, value } naming the value the placeholder holds; detail.value is missing`);
    }
    const name = `feat_${this.namespace}_${property}`;
    await this.run(`CREATE CONSTRAINT ${quote(name)} IF NOT EXISTS FOR (n:${quote(this.nsLabel)}) REQUIRE n.${quote(property)} IS UNIQUE`);
    await this.run(`MERGE (n:${quote(this.nsLabel)} {${quote(property)}: $value, ${FAULT_MARK}: true})`, { value });
  }

  private describeCatalog(): string {
    return Object.entries(this.faults)
      .flatMap(([op, faults]) => Object.keys(faults).map((f) => `${op}.${f}`))
      .join(", ");
  }

  async reset(): Promise<void> {
    if (this.proxy !== undefined && this.opened !== undefined) await this.proxy.disarm();
    // SPEC-ADPNEO-006: the triggers go first, so the namespace's graph can be deleted.
    if (this.options.writeFault !== undefined) await this.disarmWriteFault();
    const constraints = await this.run("SHOW CONSTRAINTS YIELD name WHERE name STARTS WITH $prefix RETURN name", { prefix: `feat_${this.namespace}_` }, "READ");
    for (const r of constraints.records) await this.run(`DROP CONSTRAINT ${quote(String(r.get("name")))} IF EXISTS`);
    for (;;) {
      const result = await this.run(`MATCH (n:${quote(this.nsLabel)}) WITH n LIMIT ${BATCH} DETACH DELETE n RETURN count(*) AS deleted`);
      const deleted = result.records[0]?.get("deleted");
      if (deleted === undefined || Number(plain(deleted)) === 0) break;
    }
    this.baseline = undefined;
  }
}

/** Why a value is not one Neo4j stores as a property, or undefined when it is (SPEC-ADPNEO-005). */
function unstorable(x: unknown): string | undefined {
  const scalar = (y: unknown): "string" | "number" | "boolean" | undefined =>
    typeof y === "string" ? "string" : typeof y === "number" && Number.isFinite(y) ? "number" : typeof y === "boolean" ? "boolean" : undefined;
  if (scalar(x) !== undefined) return undefined;
  if (x === null) return "it is null";
  if (typeof x === "number") return `${x} is not a finite number`;
  if (Array.isArray(x)) {
    if (x.length === 0) return undefined; // SPEC-ADPNEO-005, founder ruling 6a6aa65c: Neo4j stores an empty list
    const kinds = new Set(x.map(scalar));
    if (kinds.has(undefined)) return `the list holds ${JSON.stringify(x.find((y) => scalar(y) === undefined))}, which is not a string, a finite number or a boolean`;
    if (kinds.size > 1) return `the list mixes ${[...kinds].join(" and ")} items`;
    return undefined;
  }
  return `it is a map ${JSON.stringify(x)}`;
}

/** The shared transform's refusals, as this adapter's error (the same code). */
function translate<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SeedTransformError) throw new Neo4jAdapterError(e.code, e.detail);
    throw e;
  }
}
async function translateAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SeedTransformError) throw new Neo4jAdapterError(e.code, e.detail);
    throw e;
  }
}

export function createAdapter(config: Record<string, unknown>): FeatServiceAdapter {
  return new Neo4jAdapter(config as Neo4jConfig);
}
