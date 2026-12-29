// The system under test, as a process inside the Toxiproxy container's network namespace
// (adapters/redis/fixtures/probe.mjs starts it; part of the build, not shipped). A client of a proxied
// path must run in that namespace on Docker Desktop (adapters/fault-proxy/fixtures/probe.mjs says why).
// SPEC-ADPRDS-003: the system's client has no reconnect, no offline queue, and a 2 s deadline on the connection and
// the command.
// Line protocol on the control port: a JSON request per line, a JSON answer per line.
//   { port, pass, ns, key, value }  ->  { ok: true } | { err: "<error name or code>", message }
const net = require("net");
const { createClient } = require("/deps/node_modules/redis");

const DEADLINE_MS = 2000;

async function set(req) {
  const client = createClient({
    url: `redis://127.0.0.1:${req.port}`,
    password: req.pass,
    disableOfflineQueue: true,
    socket: { connectTimeout: DEADLINE_MS, reconnectStrategy: false },
  });
  client.on("error", () => {});
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${DEADLINE_MS} ms`), { code: "DEADLINE" })), DEADLINE_MS);
  });
  try {
    await Promise.race([
      (async () => {
        await client.connect();
        await client.sendCommand(["SET", `${req.ns}:${req.key}`, req.value]);
      })(),
      deadline,
    ]);
    return { ok: true };
  } catch (e) {
    return { err: (e && e.code) || (e && e.name) || "unknown", message: String((e && e.message) || "") };
  } finally {
    clearTimeout(timer);
    try {
      if (typeof client.destroy === "function") client.destroy();
      else if (typeof client.disconnect === "function") await client.disconnect();
    } catch {
      // the connection is already gone
    }
  }
}

net
  .createServer((c) => {
    let buf = "";
    c.on("error", () => {});
    c.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        set(JSON.parse(line)).then((r) => c.write(JSON.stringify(r) + "\n"));
      }
    });
  })
  .listen(19003, "0.0.0.0");
