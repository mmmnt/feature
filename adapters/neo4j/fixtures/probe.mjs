// The probe behind `ObserveNeo4j`, `ObserveNeo4jTransport` and `ObserveNeo4jCredentials` (SPEC-ADPNEO-001, -002, -003), and the
// script runner and servers write-fault-probe.mjs drives for `ObserveNeo4jWriteFault` (SPEC-ADPNEO-006).
// Part of the build, inside touches, not shipped.
//
// It starts, once per process, the throwaway containers the scenarios need and removes them on exit:
//   feat-neo4j-test-db-<id>      Neo4j Community (pinned image), bolt published on a free loopback port that is also
//                                its advertised address (so a routing neo4j:// URI resolves), a generated
//                                throwaway password handed to docker through the environment, never an argument
//   feat-neo4j-test-tox-<id>     Toxiproxy (pinned image), API and control port published (transport only)
//   feat-neo4j-test-peer-<id>    shares the Toxiproxy network namespace: the system's driver (peer-agent.cjs).
//                                A client of a proxied path must run there: Docker Desktop's host proxy
//                                accepts a connection the proxy refused and hides a TCP reset.
//   feat-neo4j-test-install-<id> a one-off container that installs the pinned driver for linux into
//                                .feature/neo4j-peer
// Only containers this probe created, by name, are ever touched.
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import neo4j from "neo4j-driver";
import { createAdapter, Neo4jAdapterError } from "../src/index.ts";
import { seedTransformOption, transformCalls } from "../../stdio-jsonrpc/fixtures/seed-host.mjs";
import { ensurePeerInstall } from "../../fault-proxy/fixtures/peer-install.mjs";

// Every container this file starts carries the pid of the run that owns it (ci-local's, passed in as
// FEAT_CI_LOCAL_PID, else this process; scripts/test-owner.mjs adds the container it runs in), so scripts/docker-sweep.sh can remove what a killed run left.
import { OWNER } from "../../../scripts/test-owner.mjs";
import { dockerAsync } from "../../fault-proxy/fixtures/docker-async.mjs";

export const NEO4J_IMAGE = "neo4j:2026.01.4-community";
export const TOXIPROXY_IMAGE = "ghcr.io/shopify/toxiproxy:2.12.0";
export const NODE_IMAGE = "node:22.12.0-slim";
export const DRIVER_VERSION = "6.3.0";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const PEER_DEPS = path.join(ROOT, ".feature", "neo4j-peer");
const AGENT_FILE = path.join(HERE, "peer-agent.cjs");
const CONTROL_PORT = 19002;
const KEYS = { Order: "orderId", Customer: "customerId" };
const USER = "neo4j";
// SPEC-ADPNEO-003: a user whose password starts with a space and has one inside, so a trim beyond the line ending would show.
const SPACED = ["spaced", " spaced pass-1"];
const TRANSPORT_CODES = new Set(["ServiceUnavailable", "SessionExpired"]);

const created = [];
let hooked = false;

// Every docker call a worker makes is asynchronous (docker-async.mjs), the start-up ones too: the environment starts
// while the probe module loads inside a vitest worker, and under load one `docker run` takes seconds; a worker that
// does not turn its event loop for 60 s misses vitest's RPC timeout ("Timeout calling onTaskUpdate"). The one
// synchronous call left is the removal on exit, where no event loop runs any more.
function docker(args, env) {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { encoding: "utf8", ...(env ? { env: { ...process.env, ...env } } : {}) }, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args.slice(0, 2).join(" ")} failed: ${String(stderr).trim() || error.message}`));
      else resolve(stdout.trim());
    });
  });
}

function removeAll() {
  // One call for every container this probe created, so a worker killed mid-cleanup cannot leave half.
  const names = created.splice(0);
  if (names.length > 0) spawnSync("docker", ["rm", "-f", "-v", ...names], { stdio: "ignore" });
}

function hook() {
  if (hooked) return;
  hooked = true;
  process.once("exit", removeAll);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(sig, () => {
      removeAll();
      process.exit(128);
    });
  }
}

function start(name, args, env) {
  hook();
  created.push(name);
  return docker(["run", "-d", ...OWNER, "--name", name, ...args], env);
}

async function hostPort(name, inner) {
  return Number((await docker(["port", name, `${inner}/tcp`])).split("\n")[0].split(":").pop());
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function until(what, fn, ms = 120_000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`${what} did not come up: ${last instanceof Error ? last.message : last}`);
}

// SPEC-ADPNEO-006: the servers by kind. "plain" is SPEC-ADPNEO-001's; "triggers" and "slowRefresh" run the APOC Core
// the image ships (/var/lib/neo4j/labs, installed by NEO4J_PLUGINS with no download) with triggers enabled, the
// first with a 100 ms trigger refresh and the second with a day's, so an installed trigger never takes hold.
const SERVER_ENV = {
  plain: [],
  triggers: ["-e", 'NEO4J_PLUGINS=["apoc"]', "-e", "NEO4J_apoc_trigger_enabled=true", "-e", "NEO4J_apoc_trigger_refresh=100"],
  slowRefresh: ["-e", 'NEO4J_PLUGINS=["apoc"]', "-e", "NEO4J_apoc_trigger_enabled=true", "-e", "NEO4J_apoc_trigger_refresh=86400000"],
};
const servers = new Map();
function neo4jServer() {
  return neo4jServerOf("plain");
}
export function neo4jServerOf(kind) {
  if (!servers.has(kind)) servers.set(kind, startServer(kind));
  return servers.get(kind);
}
function startServer(kind) {
  return (async () => {
    const id = randomBytes(4).toString("hex");
    const name = kind === "plain" ? `feat-neo4j-test-db-${id}` : `feat-neo4j-test-${kind.toLowerCase()}-${id}`;
    const password = randomBytes(18).toString("hex");
    const port = await freePort();
    await start(
      name,
      [
        "--rm",
        "--tmpfs", "/data", "--tmpfs", "/logs",
        "-p", `127.0.0.1:${port}:7687`,
        "-e", "NEO4J_AUTH",
        "-e", `NEO4J_server_bolt_advertised__address=127.0.0.1:${port}`,
        "-e", "NEO4J_server_memory_heap_initial__size=256m",
        "-e", "NEO4J_server_memory_heap_max__size=512m",
        "-e", "NEO4J_server_memory_pagecache_size=128m",
        ...SERVER_ENV[kind],
        NEO4J_IMAGE,
      ],
      { NEO4J_AUTH: `${USER}/${password}` },
    );
    await until("Neo4j", async () => {
      const d = neo4j.driver(`bolt://127.0.0.1:${port}`, neo4j.auth.basic(USER, password));
      try {
        await d.verifyConnectivity();
        if (kind !== "plain") return;
        // SPEC-ADPNEO-003's spaced user; Community has no roles, so a native user may write.
        const session = d.session({ database: "system" });
        try {
          await session.run("CREATE USER $u IF NOT EXISTS SET PLAINTEXT PASSWORD $p CHANGE NOT REQUIRED", { u: SPACED[0], p: SPACED[1] });
        } finally {
          await session.close();
        }
      } finally {
        await d.close().catch(() => {});
      }
    });
    return { id, name, port, password };
  })();
}

// The peer's client install is made when the probe loads, not inside the first case, so a cold install (npm in a
// container, while the other spec files do the same) is not charged to a case's timeout.
// The host's install carries only the host's binding: the peer needs the linux build of the pinned client.
// The Neo4j server starts while the peer client installs: both are slow under load and neither needs the other, so
// the suite's beforeAll waits for the longer of the two, not their sum. The promise is the memoized one awaited at the
// end of this module; the catch only keeps an early failure from being reported as unhandled before that await.
neo4jServer().catch(() => {});
await ensurePeerInstall({
  dir: PEER_DEPS,
  pkg: "neo4j-driver",
  version: DRIVER_VERSION,
  image: NODE_IMAGE,
  name: `feat-neo4j-test-install-${randomBytes(4).toString("hex")}`,
  track: (n) => {
    hook();
    created.push(n);
  },
});

let proxyPromise;
function proxyEnvironment() {
  proxyPromise ??= (async () => {
    const db = await neo4jServer();
    const tox = `feat-neo4j-test-tox-${db.id}`;
    const peer = `feat-neo4j-test-peer-${db.id}`;
    await start(tox, ["--rm", "-p", "127.0.0.1:0:8474", "-p", `127.0.0.1:0:${CONTROL_PORT}`, TOXIPROXY_IMAGE, "-host=0.0.0.0", "-proxy-metrics"]);
    await start(peer, ["--rm", `--network=container:${tox}`, "-v", `${PEER_DEPS}:/deps:ro`, "-v", `${AGENT_FILE}:/agent.cjs:ro`, NODE_IMAGE, "node", "/agent.cjs"]);
    const [apiPort, controlPort] = await Promise.all([hostPort(tox, 8474), hostPort(tox, CONTROL_PORT)]);
    const api = `http://127.0.0.1:${apiPort}`;
    await until("the Toxiproxy API", async () => {
      const r = await fetch(`${api}/version`);
      if (!r.ok) throw new Error(String(r.status));
    });
    // Ready means the agent ANSWERED: Docker Desktop's port proxy accepts a connection to a published port before
    // anything listens inside, and closes it once the inner dial fails, so a bare connect proves nothing and a first
    // request sent too early is lost. The probe request names a closed port, so the agent answers with a driver error.
    await until("the peer agent", () => new Promise((resolve, reject) => {
      const s = net.connect(controlPort, "127.0.0.1");
      let buf = "";
      s.on("connect", () => s.write(JSON.stringify({ uri: "bolt://127.0.0.1:1", user: "x", pass: "x", label: "Ready", keyprop: "k", key: "k", ns: "ready" }) + "\n"));
      s.on("data", (d) => {
        buf += d;
        if (buf.includes("\n")) { s.destroy(); resolve(); }
      });
      s.on("error", reject);
      s.on("close", () => { if (!buf.includes("\n")) reject(new Error("closed before the agent answered")); });
    }));
    // The proxy reaches the database at its container address on the bridge network, never through a published port:
    // those are bound to the host's loopback, and host.docker.internal resolves only on Docker Desktop (a Linux
    // runner's Docker has no such name, and the host's 127.0.0.1 is not the container's).
    const upstream = `${(await dockerAsync(["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", db.name])).trim()}:7687`;
    return { tox, peer, api, controlPort, upstream };
  })();
  return proxyPromise;
}

/** One request to the peer agent: the system creates a node through `uri`, returns "ok" or the driver's error code. */
function peerCreate(env, request) {
  return new Promise((resolve, reject) => {
    const s = net.connect(env.controlPort, "127.0.0.1");
    let buf = "";
    const timer = setTimeout(() => { s.destroy(); reject(new Error("the peer agent did not answer")); }, 30_000);
    s.on("connect", () => s.write(JSON.stringify(request) + "\n"));
    s.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) {
        clearTimeout(timer);
        s.destroy();
        const r = JSON.parse(buf.trim());
        resolve(r.ok ? "ok" : { code: r.err, message: r.message });
      }
    });
    s.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// A script label (a, b) is mapped to `s` + 12 hex of a sha256 that also covers a per-call salt. The container is
// shared by every scenario of a test file, and a fault leaves a constraint and a placeholder in its namespace until a
// reset: a fresh namespace per call isolates the scenarios from each other.
const SALT = randomBytes(4).toString("hex");
let calls = 0;
const namespaceOf = (label, call) => `s${createHash("sha256").update(`${label}:${SALT}:${call}`).digest("hex").slice(0, 12)}`;
const quote = (name) => "`" + name.replace(/`/g, "``") + "`";

// ServiceUnavailable and SessionExpired, and the driver's own deadline: a stalled handshake (the Timeout fault) ends as
// "Connection acquisition timed out", an error the driver gives the code "N/A".
const isTransport = (e) => TRANSPORT_CODES.has(e.code) || (e.code === "N/A" && /timed out/i.test(String(e.message)));

// SPEC-ADPNEO-006: a commit an APOC trigger refused.
const isRefused = (e) => e && e.code === "Neo.ClientError.Transaction.TransactionHookFailed";

function outcomeOf(e) {
  if (e && e.code === "Neo.ClientError.Schema.ConstraintValidationFailed") return "CONSTRAINT_VIOLATION";
  if (isRefused(e)) return "WRITE_REFUSED";
  if (e && isTransport(e)) return "TRANSPORT_FAILURE";
  throw e;
}

/**
 * SPEC-ADPNEO-003: the connection options of `ObserveNeo4jCredentials`, with the files written into `dir` (a fresh temporary
 * directory the caller removes). The secret goes only into a file, never into the options or the trace. `content` and `path`
 * apply to the file the source is about: the password file for passwordFile, the uri file for uriFile.
 */
function credentialOptions(input, db, dir, direct) {
  const source = input.source;
  const content = input.content ?? "exact";
  const login = content === "innerSpace" ? SPACED : [USER, db.password];
  const subject = source === "uriFile" ? direct : login[1];
  const body = { exact: subject, innerSpace: subject, lf: `${subject}\n`, crlf: `${subject}\r\n`, empty: "", lfOnly: "\n" }[content];
  const file = path.join(dir, "subject");
  writeFileSync(file, body);
  const where = input.path ?? "absolute";
  const named =
    where === "relative" ? path.relative(process.cwd(), file) : where === "missing" ? path.join(dir, "absent") : where === "directory" ? dir : file;
  const passwordFile = path.join(dir, "password");
  writeFileSync(passwordFile, db.password);
  const fileAuth = { user: USER, passwordFile };
  switch (source) {
    case "passwordFile":
      return { uri: direct, auth: { user: login[0], passwordFile: named } };
    case "uriFile":
      return { uriFile: named, auth: fileAuth };
    case "uriAndFile":
      return { uri: direct, uriFile: named, auth: fileAuth };
    case "uriEnvAndFile":
      return { uriEnv: "FEAT_NEO4J_TEST_URI", uriFile: named, auth: fileAuth };
    case "uriAndEnv":
      // SPEC-ADPNEO-001's rule, unchanged: the literal wins over the variable (which names an unreachable server here).
      process.env.FEAT_NEO4J_TEST_URI = "bolt://127.0.0.1:1";
      return { uri: direct, uriEnv: "FEAT_NEO4J_TEST_URI", auth: fileAuth };
    case "authMixed":
      return { uri: direct, auth: { username: "FEAT_NEO4J_TEST_USER", password: "FEAT_NEO4J_TEST_PASSWORD", user: USER, passwordFile: named } };
    case "authNoUser":
      return { uri: direct, auth: { passwordFile: named } };
    default:
      throw new Error(`unknown credentials source '${source}'`);
  }
}

async function run(input, mode, over = {}) {
  const db = await (over.server ?? neo4jServer());
  const env = mode === "writefault" || mode === "observe" || mode === "credentials" || mode === "seeds" || mode === "seedtransform" ? undefined : await proxyEnvironment();
  // SPEC-ADPNEO-005: the fake transform host in mode input.host, its requests counted in a log of this run.
  const transform = mode === "seedtransform" ? seedTransformOption(input.host, ["orderId", "customerId"]) : undefined;
  const credentialDir = mode === "credentials" ? mkdtempSync(path.join(os.tmpdir(), "feat-neo4j-cred-")) : undefined;
  if (env !== undefined) {
    const all = await (await fetch(`${env.api}/proxies`)).json();
    for (const n of Object.keys(all)) await fetch(`${env.api}/proxies/${n}`, { method: "DELETE" });
  }

  const steps = input.script.trim().split(/\s+/);
  const direct = `bolt://127.0.0.1:${db.port}`;
  const uri = input.uri === "routing" ? `neo4j://127.0.0.1:${db.port}` : input.uri === "unreachable" ? "bolt://127.0.0.1:1" : direct;
  process.env.FEAT_NEO4J_TEST_URI = uri;
  process.env.FEAT_NEO4J_TEST_USER = USER;
  process.env.FEAT_NEO4J_TEST_PASSWORD = db.password;

  const adapters = new Map();
  const call = ++calls;
  const nsOf = (l) => (l.startsWith("raw=") ? l.slice(4) : namespaceOf(l, call));
  const make = (l) => {
    const connection =
      credentialDir !== undefined
        ? credentialOptions(input, db, credentialDir, direct)
        : { uriEnv: "FEAT_NEO4J_TEST_URI", auth: { username: "FEAT_NEO4J_TEST_USER", password: "FEAT_NEO4J_TEST_PASSWORD" } };
    const options = {
      ...connection,
      keys: KEYS,
      ...(input.settleTimeoutMs !== undefined ? { settleTimeoutMs: input.settleTimeoutMs } : {}),
      ...(env !== undefined ? { proxy: { api: env.api, upstream: env.upstream } } : {}),
      ...(transform?.option !== undefined ? { seedTransform: transform.option } : {}),
      ...(over.options ?? {}),
    };
    return createAdapter({ key: "neo4j", namespace: nsOf(l), options });
  };
  const adapter = (l) => {
    let a = adapters.get(l);
    if (a === undefined) {
      a = make(l);
      adapters.set(l, a);
    }
    return a;
  };

  // The system's own driver: direct to the product (the adapter's instrument is another driver).
  let system;
  const sys = () => (system ??= neo4j.driver(direct, neo4j.auth.basic(USER, db.password)));
  const open = new Map();
  // SPEC-ADPNEO-006: a step whose write the server refused by a trigger is traced `<step>:<ns>!WRITE_REFUSED`.
  const refusable = async (kind, l, cypher, params) => {
    try {
      await write(cypher, params);
      trace.push(`${kind}:${l}`);
    } catch (err) {
      if (!isRefused(err)) throw err;
      trace.push(`${kind}:${l}!WRITE_REFUSED`);
    }
  };
  const write = async (cypher, params) => {
    const session = sys().session();
    try {
      await session.run(cypher, params);
    } finally {
      await session.close();
    }
  };

  const trace = [];
  // (amendment, re-anchored) per namespace: the last timed arm, and the heal an `answer` step scheduled for it.
  const timedArms = new Map();
  const heals = new Map();
  const body = {};
  let last;
  let lastPeek;
  let peekEqualsStop;
  const records = (rs) => rs.map((r) => `${r.type}:${r.key}`).join(",");
  try {
    for (const raw of steps) {
      // SPEC-ADPNEO-005: a step written with a trailing `!` records its refusal in the trace and the script goes on.
      const tolerant = raw.endsWith("!");
      const step = tolerant ? raw.slice(0, -1) : raw;
      const [kind, l, a, b, c, d, e] = step.split(":");
      if (tolerant) {
        try {
          await runStep(kind, l, a, b, c, d, e, step);
        } catch (err) {
          if (!(err instanceof Neo4jAdapterError)) throw err;
          trace.push(`${kind}:${l}!${err.code}`);
        }
        continue;
      }
      await runStep(kind, l, a, b, c, d, e, step);
    }
    async function runStep(kind, l, a, b, c, d, e, step) {
      const ns = kind === "createraw" ? undefined : nsOf(l);
      switch (kind) {
        case "setup":
          await adapter(l).setup();
          trace.push(`setup:${l}`);
          break;
        case "observes": {
          const o = adapter(l).observes;
          trace.push(`observes:${l}=${o.diff}/${o.state}`);
          break;
        }
        case "seed":
          await adapter(l).seed([{ type: a, values: { [KEYS[a]]: b } }]);
          trace.push(`seed:${l}`);
          break;
        // SPEC-ADPNEO-004: relationship seeds. seedrel:<ns>:<Label>:<key>:<REL>:<Label2>:<key2>[:<w>] seeds one relationship
        // (property w when given); seedboth seeds the relationship and both of its nodes in ONE call, the relationship listed
        // first; seedrelbad:<ns>:<case> seeds a relationship record that is not valid.
        case "seedrel":
          await adapter(l).seed([{ type: c, values: { from: `${a}:${b}`, to: `${d}:${e}`, ...(step.split(":")[7] !== undefined ? { w: step.split(":")[7] } : {}) } }]);
          trace.push(`seedrel:${l}`);
          break;
        case "seedboth":
          await adapter(l).seed([
            { type: c, values: { from: `${a}:${b}`, to: `${d}:${e}` } },
            { type: a, values: { [KEYS[a]]: b } },
            { type: d, values: { [KEYS[d]]: e } },
          ]);
          trace.push(`seedboth:${l}`);
          break;
        case "seedrelbad": {
          const bad = {
            nolabel: { from: "o1", to: "Order:o2" },
            undeclared: { from: "Mystery:m1", to: "Order:o2" },
            reserved: { from: "Order:o1", to: "Order:o2", count: 2 },
            badtype: { from: "Order:o1", to: "Order:o2" },
          }[a];
          await adapter(l).seed([{ type: a === "badtype" ? "NOT-A-TYPE" : "SUPERSEDED_BY", values: bad }]);
          trace.push(`seedrelbad:${l}`);
          break;
        }
        case "create": {
          let outcome = "ok";
          if (env !== undefined) {
            const listen = adapter(l).proxyListen();
            const r = await peerCreate(env, {
              uri: `bolt://127.0.0.1:${listen.slice(listen.lastIndexOf(":") + 1)}`,
              user: USER,
              pass: db.password,
              label: a,
              keyprop: KEYS[a],
              key: b,
              ns,
            });
            if (r !== "ok") outcome = isTransport(r) ? "TRANSPORT_FAILURE" : r.code;
          } else {
            try {
              await write(`CREATE (n:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $key})`, { key: b });
            } catch (err) {
              outcome = outcomeOf(err);
            }
          }
          trace.push(outcome === "ok" ? `create:${l}` : `create:${l}!${outcome}`);
          break;
        }
        case "setprop":
          await refusable(kind, l, `MATCH (n:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $key}) SET n.v = $val`, { key: b, val: c });
          break;
        case "remove":
          await refusable(kind, l, `MATCH (n:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $key}) DETACH DELETE n`, { key: b });
          break;
        case "link":
          await refusable(
            kind,
            l,
            `MATCH (x:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $k1}), (y:${quote(d)}:${quote(`ns_${ns}`)} {${quote(KEYS[d])}: $k2}) CREATE (x)-[:${quote(c)}]->(y)`,
            { k1: b, k2: e },
          );
          break;
        // SPEC-ADPNEO-006: the SYSTEM reads a node through its own driver; the trace says how many rows answered.
        case "get": {
          const session = sys().session({ defaultAccessMode: neo4j.session.READ });
          try {
            const r = await session.run(`MATCH (n:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $key}) RETURN n`, { key: b });
            trace.push(`get:${l}=${r.records.length}`);
          } finally {
            await session.close();
          }
          break;
        }
        // SPEC-ADPNEO-006: how many of the namespace's fault triggers the server lists for the database.
        case "triggers": {
          const home = sys().session();
          let database;
          try {
            database = (await home.run("CALL db.info() YIELD name RETURN name")).records[0].get("name");
          } finally {
            await home.close();
          }
          const session = sys().session({ database: "system" });
          try {
            const r = await session.run("CALL apoc.trigger.show($db) YIELD name RETURN name", { db: database });
            trace.push(`triggers:${l}=${r.records.filter((x) => String(x.get("name")).startsWith(`feat_${ns}_`)).length}`);
          } finally {
            await session.close();
          }
          break;
        }
        case "linkout":
          await write(`MATCH (x:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $key}) CREATE (x)-[:${quote(c)}]->(:Outside)`, { key: b });
          trace.push(`linkout:${l}`);
          break;
        case "createraw":
          await write(`CREATE (n:${quote(l)} {${quote(KEYS[l])}: $key})`, { key: a });
          trace.push("createraw");
          break;
        case "createmystery":
          await write(`CREATE (n:Mystery:${quote(`ns_${ns}`)} {x: 1})`, {});
          trace.push(`createmystery:${l}`);
          break;
        case "txopen": {
          const session = sys().session();
          const tx = session.beginTransaction();
          await tx.run(`CREATE (n:${quote(a)}:${quote(`ns_${ns}`)} {${quote(KEYS[a])}: $key})`, { key: b });
          open.set(l, { session, tx });
          trace.push(`txopen:${l}`);
          break;
        }
        case "txclose": {
          const t = open.get(l);
          open.delete(l);
          await t.tx.commit();
          await t.session.close();
          trace.push(`txclose:${l}`);
          break;
        }
        case "start":
          await adapter(l).startCapture();
          trace.push(`start:${l}`);
          break;
        case "peek": {
          lastPeek = await adapter(l).peekCapture();
          last = records(lastPeek);
          trace.push(`peek:${l}=${lastPeek.length}`);
          break;
        }
        case "stop": {
          const rs = await adapter(l).stopCapture();
          last = records(rs);
          if (lastPeek !== undefined) peekEqualsStop = JSON.stringify(lastPeek.map(({ timestamp, ...r }) => r)) === JSON.stringify(rs.map(({ timestamp, ...r }) => r));
          lastPeek = undefined;
          trace.push(`stop:${l}=${rs.length}`);
          break;
        }
        case "settle":
          trace.push(`settle:${l}=${await adapter(l).settle()}`);
          break;
        case "reset":
          await adapter(l).reset();
          trace.push(`reset:${l}`);
          break;
        case "read": {
          const x = adapter(l);
          const rs = await x.read(a === undefined ? {} : { expect: [{ type: a, key: { [KEYS[a]]: b } }] });
          trace.push(`read:${l}${a === undefined ? "" : `:${a}:${b}`}=${rs.length}`);
          body.readVia = x.lastReadVia;
          if (mode === "seedtransform") body.readValues = rs.map(renderValues).join(",");
          if (mode === "seeds") {
            body.readKeys = rs
              .map((r) => {
                const { from, to, relType, count, labels, ...props } = r.payload;
                const own = relType === undefined ? {} : Object.fromEntries(Object.entries(props).sort(([p], [q]) => (p < q ? -1 : 1)));
                const shown = Object.keys(own).length > 0 ? `{${Object.entries(own).map(([k, v]) => `${k}=${v}`).join(",")}}` : "";
                return `${r.key}${shown}${typeof count === "number" && count > 1 ? `x${count}` : ""}`;
              })
              .join(",");
          }
          break;
        }
        case "fault": {
          const [operation, fault] = a.split(".");
          const isConnection = operation === "Connection";
          let detail;
          let count = c;
          if (isConnection) count = b;
          // SPEC-ADPNEO-006: Write.Unavailable takes a count where the unique-constraint fault takes its detail.
          else if (fault === "Unavailable" && b !== undefined && /^(once|times[0-9]+|for[0-9]+|reset)$/.test(b)) count = b;
          else if (b !== undefined) {
            const eq = b.indexOf("=");
            detail = eq < 0 ? { property: b } : { property: b.slice(0, eq), value: b.slice(eq + 1) };
          }
          // (amendment EXT-19) fault:<ns>:Connection.<Fault>:for<ms> arms a timed fault: until reset plus forMs.
          const forMs = count !== undefined && /^for[0-9]+$/.test(count) ? Number(count.slice(3)) : undefined;
          const times = count === undefined || count === "reset" || forMs !== undefined ? "reset" : count === "once" ? 1 : Number(count.replace("times", ""));
          const arm = { operation, fault, ...(detail !== undefined ? { detail } : {}), times, ...(forMs !== undefined ? { forMs } : {}) };
          await adapter(l).fault(arm);
          if (forMs !== undefined) timedArms.set(l, { arm, forMs });
          trace.push(`fault:${l}:${a}${forMs !== undefined ? `:for${forMs}` : ""}`);
          break;
        }
        case "answer": {
          // (amendment, re-anchored: founder 2026-12-29, Q1 (a)) The trigger has answered: as the harness does, heal the
          // namespace's timed fault by the adapter's heal() forMs from now.
          const t = timedArms.get(l);
          if (t === undefined) throw new Error(`answer:${l} has no timed fault to heal`);
          heals.set(l, new Promise((resolve, reject) => setTimeout(() => adapter(l).heal(t.arm).then(resolve, reject), t.forMs)));
          trace.push(`answer:${l}`);
          break;
        }
        case "healed": {
          // Waits, with no bound of its own, until the heal the answer step scheduled has answered. A heal that never
          // comes fails the scenario at the test's timeout, never as a pass.
          const heal = heals.get(l);
          if (heal === undefined) throw new Error(`healed:${l} follows no answer step`);
          await heal;
          trace.push(`healed:${l}`);
          break;
        }
        case "fired": {
          const x = adapter(l);
          const fired = typeof x.firedFaults === "function" ? JSON.stringify(await x.firedFaults()) : "unobserved";
          trace.push(`fired:${l}=${fired}`);
          break;
        }
        // SPEC-ADPNEO-005: seeds whose values the fake transform host rewrites, plain seeds Neo4j cannot store, and the
        // number of transformSeed requests the host received.
        case "seedenc":
          await adapter(l).seed([{ type: a, values: { [KEYS[a]]: b, v: { encode: c } } }]);
          trace.push(`seedenc:${l}`);
          break;
        case "seedrelenc":
          await adapter(l).seed([{ type: c, values: { from: `${a}:${b}`, to: `${d}:${e}`, w: { encode: step.split(":")[7] } } }]);
          trace.push(`seedrelenc:${l}`);
          break;
        case "seedmix":
          await adapter(l).seed([
            { type: "Order", values: { orderId: "o1", v: { encode: "a" } } },
            { type: "Order", values: { orderId: "o2", v: { encode: "b" } } },
          ]);
          trace.push(`seedmix:${l}`);
          break;
        case "seedraw": {
          const v = { map: { x: 1 }, empty: [], mixed: [1, "a"], nulls: [1, null], nested: [[1]], null: null }[a];
          await adapter(l).seed([{ type: "Order", values: { orderId: "o1", v } }]);
          trace.push(`seedraw:${l}`);
          break;
        }
        case "calls":
          trace.push(`calls:${l}=${transformCalls(transform)}`);
          break;
        default:
          throw new Error(`unknown probe step '${step}'`);
      }
    }
    body.trace = trace.join(" ");
    if (last) body.last = last;
    if (peekEqualsStop !== undefined) body.peekEqualsStop = peekEqualsStop;
    return { status: "OK", body };
  } catch (e) {
    if (e instanceof Neo4jAdapterError) return { status: "ERR", body: { code: e.code, detail: e.detail } };
    throw e;
  } finally {
    // Roll back what the system left open, clear what the faults left, then let each adapter close what it opened.
    for (const t of open.values()) {
      await t.tx.rollback().catch(() => {});
      await t.session.close().catch(() => {});
    }
    for (const x of adapters.values()) await x.reset().catch(() => {});
    for (const x of adapters.values()) await x.teardown().catch(() => {});
    if (system !== undefined) await system.close().catch(() => {});
    if (credentialDir !== undefined) rmSync(credentialDir, { recursive: true, force: true });
    transform?.cleanup();
  }
}

export const observe = (input) => run(input, "observe");
export const observeTransport = (input) => run(input, "transport");
export const observeCredentials = (input) => run(input, "credentials");
export const observeSeeds = (input) => run(input, "seeds");
export const observeSeedTransform = (input) => run(input, "seedtransform");
/** SPEC-ADPNEO-006: the script runner against a chosen server, with extra adapter options (write-fault-probe.mjs). */
export const runWriteFault = (input, server, options) => run(input, "writefault", { server, options });

// SPEC-ADPNEO-005's readValues: a record's key, with its v (a node) or w (a relationship) as stored, `{v=[2,97,1]}`.
function renderValues(r) {
  const p = r.payload ?? {};
  const own = p.relType === undefined ? p.v : p.w;
  return `${r.key}${own === undefined ? "" : `{${p.relType === undefined ? "v" : "w"}=${typeof own === "string" ? own : JSON.stringify(own)}}`}`;
}

// SPEC-ADPHND-003 (founder ruling ba21abb2, "Transport envs start at load"): every one-time start-up of this
// probe, the Neo4j server and the transport environment (Toxiproxy and the peer agent; the peer install already runs above), runs when the module is evaluated. The handler adapter imports the module in setup(), in the
// suite's beforeAll under the hook timeout, so none of it is charged to the first case's test timeout.
await Promise.all([neo4jServer(), proxyEnvironment()]);
