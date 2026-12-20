// A recording stub for the harness probe (SPEC-RT-002). Every adapter in the fixture configs is this
// module: it appends each call it receives to one shared log and answers what its options say.
// Options: clock (bool, offers setClock), seed (bool, offers setSeed; ADR-0029), observes ({diff,state}, absent = a legacy adapter),
// state (records read() answers), faults (its catalog; absent = no fault() at all), observed (offers
// firedFaults(); default true). The response stub's Ping { appends: n } makes n calls of AppendToStream
// on the `store` service stub, each answering ok or the name of the fault that was consumed.
// Ping { hold: true } blocks inside invoke until the probe calls the shared log's release() (SPEC-RT-007).
// deliver (bool, ADR-0036): offers deliver() on either role; a payload `answer` is answered (ADR-0037).
// Ping { then: { waitMs, appends } }: after its appends, wait waitMs on the clock and append again (timed faults).
// A fault armed with forMs answers its name until arm + forMs on the clock, then heals (noted heal:<service>=<Op>/<Fault>).
// setupThrows (response only): its setup() throws an Error with that code (SPEC-RT-008).

const log = () => (globalThis.__featHarnessProbe ??= { calls: [], readHint: undefined });
const note = (s) => log().calls.push(s);
const hint = (q) =>
  (q?.expect ?? [])
    .map((e) => `${e.type}:${Object.entries(e.key ?? {}).map(([k, v]) => `${k}=${v}`).join(",")}`)
    .join(" ");

const stores = () => (log().stores ??= new Map());
// The clock a timed fault is measured on: the probe's manual clock when it injected one (SPEC-RT-003), else wall time.
const clock = () => log().clock ?? { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms) };
let opened = false; // true once any service opened its capture window in this case

export function createAdapter(config) {
  const key = config.key ?? "response";
  const o = config.key === undefined ? (config.invoke ?? {}) : (config.options ?? {});
  const adapter = {};
  if (o.observes !== undefined) adapter.observes = o.observes;
  if (o.clock === true) adapter.setClock = async (c) => note(`clock:${key}=${c}`);
  if (o.seed === true) adapter.setSeed = async (s) => note(`seed:${key}=${s}`);
  // deliver (bool, ADR-0036): offers deliver(); each delivery is noted with the event and the payload's n.
  // A delivery whose payload carries `answer` (ADR-0037) is answered { status: "OK", body: answer } on either
  // role (the harness keeps only the response role's answer); without it the delivery answers nothing.
  if (o.deliver === true)
    adapter.deliver = async (event, payload) => {
      note(`deliver:${key}=${event}${payload?.n !== undefined ? `/${payload.n}` : ""}`);
      if (payload?.answer !== undefined) return { status: "OK", body: payload.answer };
    };
  if (config.key === undefined) {
    // the response adapter. SPEC-RT-008: its setup() records the commands it was handed (none without a
    // context); with the invoke option setupThrows: <code> it throws an Error with that code.
    adapter.setup = async (_invoke, context) => {
      log().setup = context?.commands === undefined ? "none" : context.commands.join(",");
      if (typeof o.setupThrows === "string") throw Object.assign(new Error(`stub setup refused (${o.setupThrows})`), { code: o.setupThrows });
    };
    adapter.teardown = async () => {};
    adapter.invoke = async (command, input) => {
      note(`${opened ? "invoke" : "execute"}:${command}`);
      if (input?.hold === true) await new Promise((resolve) => (log().release = resolve));
      for (let i = 0; i < (input?.appends ?? 0); i++) stores().get("store")?.consume("AppendToStream");
      // Ping { then: { waitMs, appends } } (SPEC-RT-003, timed faults): wait waitMs on the clock, then append again.
      if (input?.then !== undefined) {
        await new Promise((resolve) => clock().setTimeout(resolve, input.then.waitMs ?? 0));
        for (let i = 0; i < (input.then.appends ?? 0); i++) stores().get("store")?.consume("AppendToStream");
      }
      return { status: "OK", body: {} };
    };
    return adapter;
  }
  adapter.setup = async () => {};
  adapter.teardown = async () => {};
  let armed = [];
  // A timed fault heals at its deadline (arm + forMs on the clock); the stub notes the heal the first time it is
  // observed at or after the deadline: on a call, at stopCapture, or at firedFaults.
  const heal = () => {
    for (const a of armed)
      if (a.deadline !== undefined && !a.healed && clock().now() >= a.deadline) {
        a.healed = true;
        a.remaining = 0;
        note(`heal:${key}=${a.operation}/${a.fault}`);
      }
  };
  stores().set(key, {
    consume(operation) {
      heal();
      const f = armed.find((a) => a.operation === operation && a.remaining > 0);
      if (f) {
        f.remaining -= 1;
        f.fired += 1;
      }
      note(`consume:${key}=${operation}:${f ? f.fault : "ok"}`);
    },
  });
  if (o.faults !== undefined) {
    adapter.faults = o.faults;
    adapter.fault = async (arm) => {
      note(`arm:${key}=${arm.operation}/${arm.fault}/${arm.forMs !== undefined ? `for${arm.forMs}` : arm.times}`);
      if (arm.detail !== undefined)
        log().armedDetail = Object.entries(arm.detail).map(([k, v]) => `${k}=${v}`).join(",");
      armed.push({
        ...arm,
        remaining: arm.times === "reset" ? Infinity : arm.times,
        fired: 0,
        ...(arm.forMs !== undefined ? { deadline: clock().now() + arm.forMs } : {}),
      });
    };
    if (o.observed !== false)
      adapter.firedFaults = async () => {
        heal();
        note(`fired:${key}`);
        return armed.filter((a) => a.fired > 0).map((a) => ({ operation: a.operation, fault: a.fault, count: a.fired }));
      };
  }
  adapter.reset = async () => {
    armed = [];
    opened = false;
    note(`reset:${key}`);
  };
  adapter.seed = async () => note(`seed:${key}`);
  adapter.startCapture = async () => {
    opened = true;
    note(`start:${key}`);
  };
  adapter.stopCapture = async () => {
    heal();
    note(`stop:${key}`);
    return [];
  };
  adapter.read = async (query) => {
    note(`read:${key}`);
    log().readHint = hint(query);
    return o.state ?? [];
  };
  return adapter;
}
