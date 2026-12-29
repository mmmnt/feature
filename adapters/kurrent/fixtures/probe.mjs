// The probe behind `ObserveKurrent`, `ObserveKurrentTransport`, `ObserveKurrentBrokerLoss`, `ObserveKurrentTlsHost` and
// `ObserveKurrentCredentials` (SPEC-ADPKUR-001, -002, -003, -004, -005). Part of the build, inside touches, not shipped.
//
// It starts, once per process, the throwaway containers the scenarios need and removes them on exit:
//   feat-kurrent-test-kdb-<id>   KurrentDB (pinned image), single node, dev certificate (secure: ACLs and
//                                users exist only on a secure node), projections off, in-memory database,
//                                its HTTP/gRPC port published on a random loopback port, the same number on 127.0.0.1 and on [::1]
//                                (SPEC-ADPKUR-004), or on 127.0.0.1 alone where Docker cannot publish on the IPv6 loopback
//   feat-kurrent-test-tox-<id>   Toxiproxy (pinned image), API and control port published (transport only)
//   feat-kurrent-test-peer-<id>  shares the Toxiproxy network namespace: the system's client (peer-agent.cjs).
//                                A client of a proxied path must run there: Docker Desktop's host proxy
//                                accepts a connection the proxy refused and hides a TCP reset.
//   feat-kurrent-test-install-<id>  a one-off container that installs the pinned client for linux into
//                                .feature/kurrent-peer (the host's install carries only the host's binding)
// Only containers this probe created, by name, are ever touched. Fixture users: admin (the instrument and
// the system's default), `writer` (non-admin: the system that an ACL can deny) and `reader` (cannot read $all).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANY, jsonEvent, KurrentDBClient, NO_STREAM, START, streamNameFilter } from "@kurrent/kurrentdb-client";
import { seedTransformOption, transformCalls } from "../../stdio-jsonrpc/fixtures/seed-host.mjs";
import { createAdapter, KurrentAdapterError } from "../src/index.ts";
import { ensurePeerInstall } from "../../fault-proxy/fixtures/peer-install.mjs";
import { dockerAsync } from "../../fault-proxy/fixtures/docker-async.mjs";

// Every container this file starts carries the pid of the run that owns it (ci-local's, passed in as
// FEAT_CI_LOCAL_PID, else this process; scripts/test-owner.mjs adds the container it runs in), so scripts/docker-sweep.sh can remove what a killed run left.
import { OWNER } from "../../../scripts/test-owner.mjs";

export const KURRENTDB_IMAGE = "kurrentplatform/kurrentdb:26.2.3";
export const TOXIPROXY_IMAGE = "ghcr.io/shopify/toxiproxy:2.12.0";
export const NODE_IMAGE = "node:22.12.0-slim";
export const CLIENT_VERSION = "1.3.2";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const PEER_DEPS = path.join(ROOT, ".feature", "kurrent-peer");
const CONTROL_PORT = 19002;
const SYSTEM_DEADLINE_MS = 2000;
const USERS = { admin: ["admin", "changeit"], writer: ["writer", "Writer-pw-1"], reader: ["reader", "Reader-pw-1"] };
// SPEC-ADPKUR-005: an admin whose password starts with a space and has one inside, so a trim beyond the line ending would show.
const SPACED = ["spaced", " spaced pass-1"];
// UNAVAILABLE, DEADLINE_EXCEEDED and CANCELLED from the client. A broken connection arrives from this client as an
// error of type "unknown" carrying the gRPC status (14 UNAVAILABLE, 4 DEADLINE_EXCEEDED, 1 CANCELLED), so both count.
const TRANSPORT_TYPES = new Set(["unavailable", "deadline-exceeded", "cancelled"]);
const TRANSPORT_CODES = new Set([14, 4, 1]);
const isTransport = (o) => TRANSPORT_TYPES.has(o.type) || TRANSPORT_CODES.has(o.code);

const created = [];
let hooked = false;

// Every docker call a worker makes is asynchronous (docker-async.mjs), the start-up ones too: the environment starts
// while the probe module loads inside a vitest worker, and under load one `docker run` takes seconds; a worker that
// does not turn its event loop for 60 s misses vitest's RPC timeout ("Timeout calling onTaskUpdate"). The one
// synchronous call left is the removal on exit, where no event loop runs any more.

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

function start(name, args) {
  hook();
  created.push(name);
  return dockerAsync(["run", "-d", ...OWNER, "--name", name, ...args]);
}

async function hostPort(name, inner) {
  return Number((await dockerAsync(["port", name, `${inner}/tcp`])).split("\n")[0].split(":").pop());
}

async function until(what, fn, ms = 60_000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`${what} did not come up: ${last}`);
}

function createUser(port, [login, password], groups) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ loginName: login, fullName: login, password, groups });
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path: "/users",
        method: "POST",
        rejectUnauthorized: false,
        auth: `${USERS.admin[0]}:${USERS.admin[1]}`,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on("end", () => (res.statusCode === 201 || res.statusCode === 200 ? resolve() : reject(new Error(`create user ${login}: HTTP ${res.statusCode}`))));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const connectionString = (port, user, host = "127.0.0.1", extra = "") =>
  `kurrentdb://${encodeURIComponent(user[0])}:${encodeURIComponent(user[1])}@${host}:${port}?tls=true&tlsVerifyCert=false${extra}`;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// The fixture's own clients (the system's writes, the readiness probe) name `localhost`: on Node 26 grpc-js cannot connect to an IP
// host over TLS (SPEC-ADPKUR-004). The adapter under test is handed the IP host, which is the behaviour the specs observe.
const clientString = (port, user) => connectionString(port, user, "localhost");

let kdbPromise;
function kurrent() {
  kdbPromise ??= (async () => {
    const id = randomBytes(4).toString("hex");
    const name = `feat-kurrent-test-kdb-${id}`;
    const run = (publish) =>
      start(name, [
        "--rm",
        ...publish,
        "-e", "KURRENTDB_DEV=true",
        "-e", "KURRENTDB_RUN_PROJECTIONS=None",
        "-e", "KURRENTDB_START_STANDARD_PROJECTIONS=false",
        "-e", "KURRENTDB_MEM_DB=true",
        "-e", "KURRENTDB_ENABLE_ATOM_PUB_OVER_HTTP=true",
        KURRENTDB_IMAGE,
      ]);
    // One port number on both loopbacks, so a connection string naming `localhost` reaches the node whichever address it resolves to.
    let published = false;
    for (let attempt = 0; attempt < 3 && !published; attempt++) {
      const free = await freePort();
      try {
        await run(["-p", `127.0.0.1:${free}:2113`, "-p", `[::1]:${free}:2113`]);
        published = true;
      } catch {
        await dockerAsync(["rm", "-f", "-v", name]).catch(() => {});
      }
    }
    if (!published) await run(["-p", "127.0.0.1:0:2113"]);
    const port = await hostPort(name, 2113);
    // A fresh client per attempt: one that failed while the node was starting keeps its failed channel.
    await until("KurrentDB", async () => {
      const probeClient = KurrentDBClient.connectionString(clientString(port, USERS.admin));
      try {
        for await (const _ of probeClient.readAll({ fromPosition: START, maxCount: 1, deadline: 2000 })) break;
      } finally {
        await probeClient.dispose().catch(() => {});
      }
    });
    const admin = KurrentDBClient.connectionString(clientString(port, USERS.admin));
    await until("the fixture users", async () => {
      await createUser(port, USERS.writer, []).catch((e) => { if (!/HTTP 409/.test(String(e))) throw e; });
      await createUser(port, USERS.reader, []).catch((e) => { if (!/HTTP 409/.test(String(e))) throw e; });
      await createUser(port, SPACED, ["$admins"]).catch((e) => { if (!/HTTP 409/.test(String(e))) throw e; });
    });
    return { id, name, port, admin };
  })();
  return kdbPromise;
}

const AGENT_FILE = path.join(HERE, "peer-agent.cjs");

// The peer's client install is made when the probe loads, not inside the first case, so a cold install (npm in a
// container, while the other spec files do the same) is not charged to a case's timeout.
// The host's install carries only the host's binding: the peer needs the linux build of the pinned client.
// The KurrentDB node starts while the peer client installs: both are slow under load and neither needs the other, so
// the suite's beforeAll waits for the longer of the two, not their sum. The promise is the memoized one awaited at the
// end of this module; the catch only keeps an early failure from being reported as unhandled before that await.
kurrent().catch(() => {});
await ensurePeerInstall({
  dir: PEER_DEPS,
  pkg: "@kurrent/kurrentdb-client",
  version: CLIENT_VERSION,
  image: NODE_IMAGE,
  name: `feat-kurrent-test-install-${randomBytes(4).toString("hex")}`,
  track: (n) => {
    hook();
    created.push(n);
  },
});

let proxyPromise;
function proxyEnvironment() {
  proxyPromise ??= (async () => {
    const kdb = await kurrent();
    const tox = `feat-kurrent-test-tox-${kdb.id}`;
    const peer = `feat-kurrent-test-peer-${kdb.id}`;
    await start(tox, ["--rm", "-p", "127.0.0.1:0:8474", "-p", `127.0.0.1:0:${CONTROL_PORT}`, TOXIPROXY_IMAGE, "-host=0.0.0.0", "-proxy-metrics"]);
    await start(peer, ["--rm", `--network=container:${tox}`, "-v", `${PEER_DEPS}:/deps:ro`, "-v", `${AGENT_FILE}:/agent.cjs:ro`, NODE_IMAGE, "node", "/agent.cjs"]);
    const [apiPort, controlPort] = await Promise.all([hostPort(tox, 8474), hostPort(tox, CONTROL_PORT)]);
    const api = `http://127.0.0.1:${apiPort}`;
    await until("the Toxiproxy API", async () => {
      const r = await fetch(`${api}/version`);
      if (!r.ok) throw new Error(String(r.status));
    });
    // Ready means the agent ANSWERED: Docker's port proxy accepts a connection to a published port before anything
    // listens inside, and closes it once the inner dial fails, so a bare connect proves nothing and a first request
    // sent too early is lost. The probe request names a closed port, so the agent answers with a client error.
    await until("the peer agent", () => new Promise((resolve, reject) => {
      const s = net.connect(controlPort, "127.0.0.1");
      let buf = "";
      s.on("connect", () => s.write(JSON.stringify({ cs: "kurrentdb://127.0.0.1:1?tls=false&defaultDeadline=2000", stream: "ready", type: "Ready", state: "any" }) + "\n"));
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
    const upstream = `${(await dockerAsync(["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", kdb.name])).trim()}:2113`;
    return { tox, peer, api, controlPort, upstream };
  })();
  return proxyPromise;
}

/** One request to the peer agent: the system appends through `connect`, returns "ok" or the client's error type. */
function peerAppend(env, request) {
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
        resolve(r.ok ? "ok" : { type: r.err, code: r.code });
      }
    });
    s.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// A script label (a, b) is mapped to the namespace the spec states: `s` + 12 hex of sha256(label). The containers are
// shared by every scenario of a test file, so each run ends the way the runner's case ends, with reset() on every adapter
// it created (a soft delete of its streams). A namespace reused after that gets the server's own `$metadata` {"$tb": n}
// from its next append, which the capture drops (founder ruling 2026-11-09, Kurrent $tb A).
const namespaceOf = (label) => `s${createHash("sha256").update(label).digest("hex").slice(0, 12)}`;
const upperSnake = (type) => type.toUpperCase().replace(/-/g, "_");

// Per case, so asynchronous: a blocking call here, twice a case, starves the worker's event loop (docker-async.mjs).
async function containerState(name) {
  const state = await dockerAsync(["inspect", "--format", "{{.State.Status}}", name]);
  return state === "exited" ? "stopped" : state;
}

/**
 * SPEC-ADPKUR-005: the options of `ObserveKurrentCredentials`, with the file written into `dir` (a fresh temporary directory the
 * caller removes). The secret goes only into the file, never into the options or the trace.
 */
function credentialOptions(input, kdb, dir) {
  const source = input.source;
  const content = input.content ?? "exact";
  const login = content === "innerSpace" ? SPACED : USERS.admin;
  const bare = connectionString(kdb.port, login).replace(/\/\/[^@]*@/, "//");
  let secret = source === "connectionStringFile" ? connectionString(kdb.port, login) : login[1];
  if (content === "withCaFile") secret += `&tlsCAFile=${path.join(dir, "ca.pem")}`;
  const body = { exact: secret, innerSpace: secret, withCaFile: secret, lf: `${secret}\n`, crlf: `${secret}\r\n`, empty: "", lfOnly: "\n" }[content];
  const file = path.join(dir, "credential");
  writeFileSync(file, body);
  const where = input.path ?? "absolute";
  const named =
    where === "relative" ? path.relative(process.cwd(), file) : where === "missing" ? path.join(dir, "absent") : where === "directory" ? dir : file;
  switch (source) {
    case "passwordFile":
      return { connectionString: bare, system: { user: login[0], passwordFile: named } };
    case "connectionStringFile":
      return { connectionStringFile: named };
    case "connectionStringAndFile":
      return { connectionString: bare, connectionStringFile: named };
    case "systemMixed":
      return {
        connectionString: bare,
        system: { username: "FEAT_KURRENT_TEST_USER", password: "FEAT_KURRENT_TEST_PASSWORD", user: login[0], passwordFile: named },
      };
    default:
      throw new Error(`unknown credentials source '${source}'`);
  }
}

async function run(input, mode) {
  const kdb = await kurrent();
  const env = mode === "observe" || mode === "tls-host" || mode === "credentials" || mode === "seedtransform" ? undefined : await proxyEnvironment();
  // SPEC-ADPKUR-006: the fake transform host in mode input.host, its requests counted in a log of this run.
  const transform = mode === "seedtransform" ? seedTransformOption(input.host, ["stream"]) : undefined;
  const credentialDir = mode === "credentials" ? mkdtempSync(path.join(os.tmpdir(), "feat-kurrent-cred-")) : undefined;
  if ((await containerState(kdb.name)) === "paused") await dockerAsync(["unpause", kdb.name]);
  if (env !== undefined) {
    const all = await (await fetch(`${env.api}/proxies`)).json();
    for (const n of Object.keys(all)) await fetch(`${env.api}/proxies/${n}`, { method: "DELETE" });
  }

  const steps = (input.script ?? "setup:a").trim().split(/\s+/);

  const credentials = input.credentials === "reader" ? USERS.reader : USERS.admin;
  process.env.FEAT_KURRENT_TEST_USER = credentials[0];
  process.env.FEAT_KURRENT_TEST_PASSWORD = credentials[1];
  process.env.FEAT_KURRENT_TEST_CONNECTION =
    mode === "tls-host"
      ? `kurrentdb://${input.host}:${kdb.port}?${input.tls === "omit" ? "" : `tls=${input.tls ?? true}&`}tlsVerifyCert=false`
      : connectionString(kdb.port, USERS.admin).replace(/\/\/[^@]*@/, "//");
  process.env.AWS_EC2_METADATA_DISABLED = "true";

  const adapters = new Map();
  // Adapters whose namespace holds something the run left behind (a seed, a write, an armed fault, a delete).
  const dirty = new Set();
  const writers = new Map();
  const writerFor = (user) => {
    if (!writers.has(user)) writers.set(user, KurrentDBClient.connectionString(clientString(kdb.port, USERS[user])));
    return writers.get(user);
  };
  const nsOf = (l) => (l.startsWith("raw=") ? l.slice(4) : namespaceOf(l));
  const make = (l) => {
    const connection =
      credentialDir !== undefined
        ? credentialOptions(input, kdb, credentialDir)
        : {
            connectionStringEnv: "FEAT_KURRENT_TEST_CONNECTION",
            system: { username: "FEAT_KURRENT_TEST_USER", password: "FEAT_KURRENT_TEST_PASSWORD" },
          };
    const options = {
      ...connection,
      ...(input.settleTimeoutMs !== undefined ? { settleTimeoutMs: input.settleTimeoutMs } : {}),
      ...(input.nodeMajor !== undefined ? { nodeMajor: input.nodeMajor } : {}),
      ...(env !== undefined
        ? {
            proxy: {
              api: env.api,
              upstream: env.upstream,
              ...(mode === "broker-loss" ? { container: kdb.name } : {}),
            },
          }
        : {}),
      ...(transform?.option !== undefined ? { seedTransform: transform.option } : {}),
    };
    return createAdapter({ key: "kurrent", namespace: nsOf(l), options });
  };
  const adapter = (l) => {
    let a = adapters.get(l);
    if (a === undefined) {
      a = make(l);
      adapters.set(l, a);
    }
    return a;
  };

  const trace = [];
  // (amendment, re-anchored) per namespace: the last timed arm, and the heal an `answer` step scheduled for it.
  const timedArms = new Map();
  const heals = new Map();
  let last;
  let lastPeek;
  let peekEqualsStop;
  let lastPayloads;
  let readPayloads;
  const records = (rs) => rs.map((r) => `${r.key}/${r.type}`).join(",");
  // A stream may hold `:` (flmnt's ids do, `<workspace>::domain`): kind and label first, a type last, the stream between.
  const TYPED = new Set(["seed", "write", "writenew", "writeuser", "meta"]);
  const STREAMED = new Set(["delete", "tombstone"]);
  try {
    for (const raw of steps) {
      // SPEC-ADPKUR-006: a step written with a trailing `!` records its refusal in the trace and the script goes on.
      const tolerant = raw.endsWith("!");
      const step = tolerant ? raw.slice(0, -1) : raw;
      if (!tolerant) {
        await runStep(step);
        continue;
      }
      try {
        await runStep(step);
      } catch (err) {
        if (!(err instanceof KurrentAdapterError)) throw err;
        const [kind, l] = step.split(":");
        trace.push(`${kind}:${l}!${err.code}`);
      }
    }
    async function runStep(step) {
      const parts = step.split(":");
      let [kind, l, a, b, c] = parts;
      if (TYPED.has(kind) && parts.length > 4) [a, b] = [parts.slice(2, -1).join(":"), parts.at(-1)];
      if (STREAMED.has(kind)) a = parts.slice(2).join(":");
      switch (kind) {
        case "setup":
          await adapter(l).setup();
                    trace.push(`setup:${l}`);
          break;
        case "target": {
          // The host(s) the client is handed: the authority without credentials and ports.
          const authority = /^[^:]+:\/\/([^/?#]*)/.exec(adapter(l).connectionTarget())[1];
          const hosts = authority.slice(authority.lastIndexOf("@") + 1).split(",").map((h) => (h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.replace(/:\d*$/, "")));
          trace.push(`target:${l}=${hosts.join(",")}`);
          break;
        }
        case "rule":
          trace.push(`rule:${l}=${adapter(l).connectionRefusal() ?? "none"}`);
          break;
        case "params": {
          // The user name and the query string; the secret, the host and the port are removed.
          const target = adapter(l).connectionTarget();
          const user = /^[^:]+:\/\/([^:@/?#]*)/.exec(target)[1];
          trace.push(`params:${l}=${user}${target.includes("?") ? target.slice(target.indexOf("?")) : ""}`);
          break;
        }
        case "seed":
          dirty.add(adapter(l));
          await adapter(l).seed([{ type: b, values: { stream: a } }]);
          trace.push(`seed:${l}`);
          break;
        case "write":
        case "writenew":
        case "writenull":
        case "writeuser": {
          dirty.add(adapter(l));
          const stream = `${nsOf(l)}.${a}`;
          const state = kind === "writenew" ? "nostream" : "any";
          let outcome;
          if (env !== undefined) {
            const listen = adapter(l).proxyListen();
            const cs = connectionString(listen.slice(listen.lastIndexOf(":") + 1), USERS.admin, "127.0.0.1", `&defaultDeadline=${SYSTEM_DEADLINE_MS}`);
            outcome = await peerAppend(env, { cs, stream, type: b, state });
          } else {
            try {
              await writerFor(kind === "writeuser" ? "writer" : "admin").appendToStream(stream, jsonEvent({ type: b, data: kind === "writenull" ? null : {} }), { streamState: state === "nostream" ? NO_STREAM : ANY });
              outcome = "ok";
            } catch (e) {
              outcome = { type: e.type ?? "unknown", code: e.code };
            }
          }
          if (outcome === "ok") trace.push(`${kind}:${l}`);
          else trace.push(`${kind}:${l}!${isTransport(outcome) ? "TRANSPORT_FAILURE" : upperSnake(outcome.type)}`);
          break;
        }
        case "delete":
          dirty.add(adapter(l));
          await kdb.admin.deleteStream(`${nsOf(l)}.${a}`);
          trace.push(`delete:${l}`);
          break;
        case "tombstone":
          dirty.add(adapter(l));
          await kdb.admin.tombstoneStream(`${nsOf(l)}.${a}`);
          trace.push(`tombstone:${l}`);
          break;
        case "meta": {
          dirty.add(adapter(l));
          const [k, v] = b.split("=");
          await kdb.admin.setStreamMetadata(`${nsOf(l)}.${a}`, { [k]: Number(v) });
          trace.push(`meta:${l}`);
          break;
        }
        case "writeraw":
          await kdb.admin.appendToStream(`elsewhere.${l}`, jsonEvent({ type: a, data: {} }), { streamState: ANY });
          trace.push("writeraw");
          break;
        case "start":
          await adapter(l).startCapture();
          trace.push(`start:${l}`);
          break;
        case "peek": {
          lastPeek = await adapter(l).peekCapture();
          last = records(lastPeek);
          lastPayloads = lastPeek.map((r) => r.payload);
          trace.push(`peek:${l}=${lastPeek.length}`);
          break;
        }
        case "stop": {
          const rs = await adapter(l).stopCapture();
          last = records(rs);
          lastPayloads = rs.map((r) => r.payload);
          if (lastPeek !== undefined) peekEqualsStop = JSON.stringify(lastPeek) === JSON.stringify(rs);
          lastPeek = undefined;
          trace.push(`stop:${l}=${rs.length}`);
          break;
        }
        case "settle":
          trace.push(`settle:${l}=${await adapter(l).settle()}`);
          break;
        case "reset":
          dirty.delete(adapter(l));
          await adapter(l).reset();
          trace.push(`reset:${l}`);
          break;
        case "read": {
          const rs = await adapter(l).read(a === undefined ? {} : { expect: [{ type: "*", key: { stream: a } }] });
          trace.push(`read:${l}${a === undefined ? "" : `:${a}`}=${rs.length}`);
          readPayloads = JSON.stringify(rs.map((r) => r.payload));
          break;
        }
        case "fault": {
          const [operation, fault] = a.split(".");
          dirty.add(adapter(l));
          const isConnection = operation === "Connection";
          const stream = isConnection ? undefined : b;
          const count = isConnection ? b : c;
          // (amendment EXT-19) fault:<ns>:Connection.<Fault>:for<ms> arms a timed fault: until reset plus forMs.
          const forMs = count !== undefined && /^for[0-9]+$/.test(count) ? Number(count.slice(3)) : undefined;
          const times = count === undefined || count === "reset" || forMs !== undefined ? "reset" : count === "once" ? 1 : Number(count.replace("times", ""));
          const arm = { operation, fault, ...(stream !== undefined ? { detail: { stream } } : {}), times, ...(forMs !== undefined ? { forMs } : {}) };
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
          const fired = typeof adapter(l).firedFaults === "function" ? JSON.stringify(await adapter(l).firedFaults()) : "unobserved";
          trace.push(`fired:${l}=${fired}`);
          break;
        }
        case "container":
          trace.push(`container=${await containerState(kdb.name)}`);
          break;
        // SPEC-ADPKUR-006: seeds whose data the fake transform host rewrites, plain seeds Kurrent cannot hold, and the
        // number of transformSeed requests the host received.
        case "seedenc": {
          // seedenc:<ns>:<stream>:<Type>:<text>
          const [, , stream, type, text] = parts;
          dirty.add(adapter(l));
          await adapter(l).seed([{ type, values: { stream, v: { encode: text } } }]);
          trace.push(`seedenc:${l}`);
          break;
        }
        case "seedmix":
          dirty.add(adapter(l));
          await adapter(l).seed([
            { type: "Placed", values: { stream: "orders", v: { encode: "a" } } },
            { type: "Placed", values: { stream: "orders", v: { encode: "b" } } },
          ]);
          trace.push(`seedmix:${l}`);
          break;
        case "seedraw": {
          const values = { streamnum: { stream: 1 }, streamempty: { stream: "" }, scalar: 5, string: "x", list: [1], null: null }[a];
          dirty.add(adapter(l));
          await adapter(l).seed([{ type: "Placed", values }]);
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
    const body = { trace: trace.join(" ") };
    if (last) body.last = last;
    // lastPayloads is SPEC-ADPKUR-001's answer (its 2026-11-20 amendment); the other specs' results do not carry it.
    if (mode === "observe" && lastPayloads !== undefined && lastPayloads.length > 0) body.lastPayloads = lastPayloads;
    if (mode === "seedtransform" && readPayloads !== undefined) body.readPayloads = readPayloads;
    if (peekEqualsStop !== undefined) body.peekEqualsStop = peekEqualsStop;
    return { status: "OK", body };
  } catch (e) {
    if (e instanceof KurrentAdapterError) return { status: "ERR", body: { code: e.code, detail: e.detail } };
    throw e;
  } finally {
    // Put the product back before anything else touches it, then let each adapter close what it opened.
    if ((await containerState(kdb.name).catch(() => "")) === "paused") await dockerAsync(["unpause", kdb.name]);
    for (const a of adapters.values()) {
      if (dirty.has(a)) await a.reset().catch(() => {});
      await a.teardown().catch(() => {});
    }
    for (const w of writers.values()) await w.dispose().catch(() => {});
    if (credentialDir !== undefined) rmSync(credentialDir, { recursive: true, force: true });
    transform?.cleanup();
  }
}

export const observe = (input) => run(input, "observe");
export const observeTransport = (input) => run(input, "transport");
export const observeBrokerLoss = (input) => run(input, "broker-loss");
export const observeTlsHost = (input) => run(input, "tls-host");
export const observeCredentials = (input) => run(input, "credentials");
export const observeSeedTransform = (input) => run(input, "seedtransform");

// SPEC-ADPHND-003 (founder ruling ba21abb2, "Transport envs start at load"): every one-time start-up of this
// probe, the KurrentDB server and the transport environment (Toxiproxy and the peer agent; the peer install already runs above), runs when the module is evaluated. The handler adapter imports the module in setup(), in the
// suite's beforeAll under the hook timeout, so none of it is charged to the first case's test timeout.
await Promise.all([kurrent(), proxyEnvironment()]);
