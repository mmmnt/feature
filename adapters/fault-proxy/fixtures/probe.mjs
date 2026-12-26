// The probe behind `ProbeFaultProxy` (SPEC-FPX-001). Part of the build, not shipped.
//
// It starts, once per process, the throwaway containers the scenarios need and removes them on exit:
//   feat-fpx-test-tox-<id>     Toxiproxy (pinned image), API and control port published on loopback
//   feat-fpx-test-peer-<id>    shares the Toxiproxy network namespace: the TCP echo server (counts the
//                              messages it receives) and the client that plays "the system under test"
//   feat-fpx-test-broker-<id>  a `sleep` container: the broker BrokerLoss pauses or stops
// The client runs in the Toxiproxy namespace on purpose. A client reaching a published port goes
// through the container runtime's host proxy, which accepts a connection the proxy has refused and
// hides a TCP reset behind a plain close; in the shared namespace the client sees what a real client
// of the product would: ECONNREFUSED, ECONNRESET, silence.
// Only containers this probe created, by name, are ever touched.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { createFaultProxy, FaultProxyError } from "../src/index.ts";
import { dockerAsync } from "./docker-async.mjs";

// Every container this file starts carries the pid of the run that owns it (ci-local's, passed in as
// FEAT_CI_LOCAL_PID, else this process; scripts/test-owner.mjs adds the container it runs in), so scripts/docker-sweep.sh can remove what a killed run left.
import { OWNER } from "../../../scripts/test-owner.mjs";

export const TOXIPROXY_IMAGE = "ghcr.io/shopify/toxiproxy:2.12.0";
export const NODE_IMAGE = "node:22.12.0-slim";

const ECHO_PORT = 19001;
const CONTROL_PORT = 19002;
const PRODUCT = "echo";

// The agent in the peer container. Nothing it answers waits on a timer, except a send's 300 ms bound for the
// absence a Timeout predicts (SPEC-FPX-001 as amended, items 2 to 5; owner rulings 14 and 15):
//   count                    the messages the echo server has received
//   mark                     a script begins: closes are counted from here, for connections accepted from here
//   send <port> <t> <text>   connect, write, answer the first client event: echo, refused, reset, closed; <t> is
//                            the Timeout the script armed on that path: none (no timer at all), down (the 300 ms
//                            bound starts once the echo server has received and echoed the text) or up (it starts
//                            at the write); the bound answers timeout
//   hold <key> <port> <text> connect, write, keep the client open; answers once the echo server has echoed the text
//   release <key>            close the held client; answers once the echo server has seen its connection close
//   closed <n>               answers once the echo server has seen n connections close since the mark
const AGENT = `
const net = require("net");
let count = 0;
let epoch = 0;
let closed = 0;
const echoed = [];
const closeWaiters = [];
const held = new Map();
const wakeClosed = () => {
  for (let i = closeWaiters.length - 1; i >= 0; i--) if (closed >= closeWaiters[i].n) closeWaiters.splice(i, 1)[0].fn();
};
net.createServer((s) => {
  const e = epoch;
  s.on("data", (d) => { count++; s.write(d, () => { const w = echoed.shift(); if (w) w(s); }); });
  s.on("error", () => {});
  s.on("close", () => { s.gone = true; if (e === epoch) { closed++; wakeClosed(); } });
}).listen(${ECHO_PORT}, "127.0.0.1");
function send(port, timeout, text, reply) {
  let done = false;
  let timer;
  const bound = () => { if (!done) timer = setTimeout(() => fin("timeout"), 300); };
  const s = net.connect(Number(port), "127.0.0.1");
  const fin = (r) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    const i = echoed.indexOf(bound);
    if (i >= 0) echoed.splice(i, 1);
    try { s.destroy(); } catch {}
    reply(r);
  };
  if (timeout === "down") echoed.push(bound);
  s.on("connect", () => s.write(text, () => { if (timeout === "up") bound(); }));
  s.on("data", () => fin("echo"));
  s.on("error", (e) => fin(e.code === "ECONNREFUSED" ? "refused" : e.code === "ECONNRESET" ? "reset" : "error:" + e.code));
  s.on("close", () => fin("closed"));
}
function hold(key, port, text, reply) {
  let done = false;
  const s = net.connect(Number(port), "127.0.0.1");
  const fin = (r) => { if (done) return; done = true; const i = echoed.indexOf(onEcho); if (i >= 0) echoed.splice(i, 1); reply(r); };
  const onEcho = (server) => { held.set(key, { client: s, server }); fin("held"); };
  echoed.push(onEcho);
  s.on("connect", () => s.write(text));
  s.on("error", (e) => fin("error:" + e.code));
  s.on("close", () => fin("closed"));
}
function release(key, reply) {
  const h = held.get(key);
  if (!h) return reply("error:not-held");
  held.delete(key);
  if (!h.server.gone) h.server.once("close", () => reply("released"));
  h.client.destroy();
  if (h.server.gone) reply("released");
}
net.createServer((c) => {
  let buf = "";
  c.on("error", () => {});
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const answer = (r) => c.write(r + "\\n");
      const [verb, ...args] = line.split(" ");
      if (verb === "count") answer(String(count));
      else if (verb === "mark") {
        epoch++;
        closed = 0;
        echoed.length = 0;
        for (const h of held.values()) h.client.destroy();
        held.clear();
        answer("ok");
      } else if (verb === "send") send(args[0], args[1], args.slice(2).join(" "), answer);
      else if (verb === "hold") hold(args[0], args[1], args.slice(2).join(" "), answer);
      else if (verb === "release") release(args[0], answer);
      else if (verb === "closed") {
        const n = Number(args[0]);
        if (closed >= n) answer(String(closed));
        else closeWaiters.push({ n, fn: () => answer(String(closed)) });
      }
    }
  });
}).listen(${CONTROL_PORT}, "0.0.0.0");
`;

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

let envPromise;

async function until(what, fn) {
  const deadline = Date.now() + 30_000;
  let last;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`${what} did not come up: ${last}`);
}

function control(port, line) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    s.on("connect", () => s.write(line + "\n"));
    s.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) {
        s.destroy();
        resolve(buf.trim());
      }
    });
    s.on("error", reject);
    s.on("close", () => buf.includes("\n") || reject(new Error("control connection closed")));
  });
}

async function hostPort(name, inner) {
  return Number((await dockerAsync(["port", name, `${inner}/tcp`])).split("\n")[0].split(":").pop());
}

function environment() {
  envPromise ??= (async () => {
    const id = randomBytes(4).toString("hex");
    const tox = `feat-fpx-test-tox-${id}`;
    const peer = `feat-fpx-test-peer-${id}`;
    const broker = `feat-fpx-test-broker-${id}`;
    await start(tox, ["--rm", "-p", "127.0.0.1:0:8474", "-p", `127.0.0.1:0:${CONTROL_PORT}`, TOXIPROXY_IMAGE, "-host=0.0.0.0", "-proxy-metrics"]);
    await Promise.all([
      start(peer, ["--rm", `--network=container:${tox}`, NODE_IMAGE, "node", "-e", AGENT]),
      start(broker, [NODE_IMAGE, "sleep", "900"]),
    ]);
    const [apiPort, controlPort] = await Promise.all([hostPort(tox, 8474), hostPort(tox, CONTROL_PORT)]);
    const api = `http://127.0.0.1:${apiPort}`;
    await until("the Toxiproxy API", async () => {
      const r = await fetch(`${api}/version`);
      if (!r.ok) throw new Error(String(r.status));
    });
    await until("the echo peer", () => control(controlPort, "count"));
    return { tox, peer, broker, api, controlPort };
  })();
  return envPromise;
}

async function restoreBroker(env) {
  const state = await dockerAsync(["inspect", "--format", "{{.State.Status}}", env.broker]);
  if (state === "paused") await dockerAsync(["unpause", env.broker]);
  else if (state !== "running") await dockerAsync(["start", env.broker]);
}

async function wipeProxies(env) {
  const all = await (await fetch(`${env.api}/proxies`)).json();
  for (const name of Object.keys(all)) await fetch(`${env.api}/proxies/${name}`, { method: "DELETE" });
}

const UNREACHABLE_API = "http://127.0.0.1:1";

export async function probe(input) {
  const env = await environment();
  await restoreBroker(env);
  await wipeProxies(env);

  const api = input.api === "unreachable" ? UNREACHABLE_API : env.api;
  let container = env.broker;
  if (input.container === "none") container = undefined;
  else if (input.container === "missing") {
    container = "feat-missing";
    // The scenario names a container that must not exist; refuse to run it against one that does.
    const exists = await dockerAsync(["inspect", container]).then(() => true, () => false);
    if (exists) throw new Error(`the container '${container}' exists, so the CONTAINER_NOT_FOUND scenario cannot run`);
  }
  const runtime = input.runtime === "missing" ? "feat-fpx-test-no-such-runtime" : (input.runtime ?? "docker");
  const metrics = input.metrics === "on" ? `${env.api}/metrics` : undefined;

  const libs = new Map();
  const listens = [];
  const lib = (ns) => {
    let l = libs.get(ns);
    if (!l) {
      l = createFaultProxy({
        api,
        product: PRODUCT,
        upstream: `127.0.0.1:${ECHO_PORT}`,
        namespace: ns,
        ...(container !== undefined ? { container } : {}),
        ...(metrics !== undefined ? { metrics } : {}),
        runtime,
      });
      libs.set(ns, { lib: l, listen: undefined });
      l = libs.get(ns);
    }
    return l;
  };
  const proxyName = (ns) => `feat-${ns}-${PRODUCT}`;

  const countAt = async () => Number(await control(env.controlPort, "count"));
  // Closes are counted from here, for the connections this script opens: none that an earlier script left closing.
  await control(env.controlPort, "mark");
  const before = await countAt();
  // Per namespace: the Timeout streams the script has armed (the agent bounds a send only on such a path), and the
  // proxied connections it has opened by a send that was not refused (Toxiproxy dials the upstream when it accepts).
  const timeouts = new Map();
  const opened = new Map();
  const portOf = (ns) => {
    const listen = lib(ns).listen;
    return listen.slice(listen.lastIndexOf(":") + 1);
  };
  // Per namespace: when its last timed arm resolved and for how long (EXT-19), for `healed`.
  const timed = new Map();
  const trace = [];
  let lastIsOpen = false;
  try {
    for (const step of input.script.trim().split(/\s+/)) {
      const [kind, a, b, c] = step.split(":");
      lastIsOpen = false;
      switch (kind) {
        case "open": {
          const entry = lib(a);
          const opened = await entry.lib.open();
          entry.listen = opened.listen;
          listens.push(opened.listen);
          trace.push(`open:${a}`);
          lastIsOpen = true;
          break;
        }
        case "send": {
          const port = portOf(a);
          const text = step.slice(kind.length + a.length + 2);
          const armed = timeouts.get(a) ?? new Set();
          const timeout = armed.has("upstream") ? "up" : armed.has("downstream") ? "down" : "none";
          const outcome = await control(env.controlPort, `send ${port} ${timeout} ${text}`);
          if (outcome !== "refused") opened.set(a, (opened.get(a) ?? 0) + 1);
          trace.push(`send:${a}=${outcome}`);
          break;
        }
        case "hold": {
          const port = portOf(a);
          const text = step.slice(kind.length + a.length + 2);
          const outcome = await control(env.controlPort, `hold ${a} ${port} ${text}`);
          if (outcome !== "held") throw new Error(`hold:${a} did not hold its connection: ${outcome}`);
          trace.push(`hold:${a}`);
          break;
        }
        case "release": {
          const outcome = await control(env.controlPort, `release ${a}`);
          if (outcome !== "released") throw new Error(`release:${a} failed: ${outcome}`);
          trace.push(`release:${a}`);
          break;
        }
        case "arm": {
          // arm:<ns>:<Fault>[:<stream or mode>][:for<ms>] (amendment EXT-19: a trailing for<ms> arms with forMs)
          const rest = step.split(":").slice(3);
          const timedPart = rest.length > 0 && /^for[0-9]+$/.test(rest[rest.length - 1]) ? rest.pop() : undefined;
          const forMs = timedPart === undefined ? undefined : Number(timedPart.slice(3));
          const where = rest[0];
          const detail = {};
          if (b === "BrokerLoss") detail.mode = where ?? "pause";
          else if (where !== undefined) detail.stream = where;
          await lib(a).lib.arm(b, detail, forMs === undefined ? undefined : { forMs });
          if (forMs !== undefined) timed.set(a, { at: performance.now(), forMs });
          if (b === "Timeout") timeouts.set(a, (timeouts.get(a) ?? new Set()).add(where ?? "downstream"));
          trace.push(`arm:${a}`);
          break;
        }
        case "disarm":
          await lib(a).lib.disarm();
          timeouts.delete(a);
          timed.delete(a);
          trace.push(`disarm:${a}`);
          break;
        case "healed": {
          // (amendment EXT-19) Waits, with no bound of its own, until the library reports nothing armed: its own heal.
          // A heal that never comes fails the scenario at the test's timeout, never as a pass.
          const l = lib(a).lib;
          while (l.armed().length > 0) await new Promise((r) => setTimeout(r, 10));
          const t = timed.get(a);
          timed.delete(a);
          timeouts.delete(a);
          trace.push(`healed:${a}=${t !== undefined && performance.now() - t.at >= t.forMs ? "after" : "early"}`);
          break;
        }
        case "wait": {
          // (amendment EXT-19) A fixed wait, only to prove an absence: a cancelled heal never fires.
          await new Promise((r) => setTimeout(r, Number(a)));
          trace.push(`wait:${a}`);
          break;
        }
        case "armed":
          trace.push(`armed:${a}=${lib(a).lib.armed().join(",")}`);
          break;
        case "toxics": {
          const rows = await (await fetch(`${env.api}/proxies/${proxyName(a)}/toxics`)).json();
          trace.push(`toxics:${a}=${rows.length}`);
          break;
        }
        case "enabled": {
          const p = await (await fetch(`${env.api}/proxies/${proxyName(a)}`)).json();
          trace.push(`enabled:${a}=${p.enabled}`);
          break;
        }
        case "container": {
          const state = await dockerAsync(["inspect", "--format", "{{.State.Status}}", env.broker]);
          trace.push(`container=${state === "exited" ? "stopped" : state}`);
          break;
        }
        case "traffic": {
          // Toxiproxy counts a connection when it closes, and closes the upstream after adding both upstream-direction
          // counters: wait, on the echo server's close events and with no timer, for as many closes as the sends
          // through <ns> opened, then read once.
          if (metrics !== undefined) await control(env.controlPort, `closed ${opened.get(a) ?? 0}`);
          const t = await lib(a).lib.traffic();
          trace.push(`traffic:${a}=${t === "unobserved" ? "unobserved" : t.received + t.sent > 0 ? "seen" : "none"}`);
          break;
        }
        default:
          throw new Error(`unknown probe step '${step}'`);
      }
    }
    if (lastIsOpen && listens.length > 1) {
      trace.push(`listen=${listens[listens.length - 1] === listens[listens.length - 2] ? "same" : "distinct"}`);
    }
    const upstreamSaw = (await countAt()) - before;
    return { status: "OK", body: { trace: trace.join(" "), upstreamSaw } };
  } catch (e) {
    if (e instanceof FaultProxyError) return { status: "ERR", body: { code: e.code, detail: e.detail } };
    throw e;
  } finally {
    for (const { lib: l } of libs.values()) await l.close().catch(() => {});
    await restoreBroker(env).catch(() => {});
  }
}

// SPEC-ADPHND-003 (founder ruling ba21abb2, "Transport envs start at load"): every one-time start-up of this
// probe, Toxiproxy and its echo upstream, runs when the module is evaluated. The handler adapter imports the module in setup(), in the
// suite's beforeAll under the hook timeout, so none of it is charged to the first case's test timeout.
await environment();
