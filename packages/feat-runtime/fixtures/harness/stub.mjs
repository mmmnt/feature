// A recording stub for the harness probe (SPEC-RT-002). Every adapter in the fixture configs is this
// module: it appends each call it receives to one shared log and answers what its options say.
// Options: clock (bool, offers setClock), seed (bool, offers setSeed; ADR-0029), observes ({diff,state}, absent = a legacy adapter),
// state (records read() answers), faults (its catalog; absent = no fault() at all), observed (offers
// firedFaults(); default true). The response stub's Ping { appends: n } makes n calls of AppendToStream
// on the `store` service stub, each answering ok or the name of the fault that was consumed.
// Ping { hold: true } blocks inside invoke until the probe calls the shared log's release() (SPEC-RT-007).
// deliver (bool, ADR-0036): offers deliver() on either role; a payload `answer` is answered (ADR-0037).
// Timed faults (SPEC-RT-003, re-anchored by flmnt e980a9f5): Ping { delayMs } waits delayMs on the clock inside the invoke
// before its appends; Ping { then: { waitMs, appends } } answers at once and makes the further appends waitMs after the
// answer, on the clock, outside the invoke; Ping { throws: true } throws after its appends, so the trigger never answers.
// A delivered payload carrying delayMs and appends does the same inside the delivery. A fault armed with forMs is held
// with no deadline until heal() (noted heal:<service>=<Op>/<Fault>); heal: false leaves heal() out. settle: true offers
// settle(), which answers true once every pending further append has been made.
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
      if (payload?.delayMs !== undefined) await new Promise((resolve) => clock().setTimeout(resolve, payload.delayMs));
      for (let i = 0; i < (payload?.appends ?? 0); i++) stores().get("store")?.consume("AppendToStream");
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
      note(`${opened ? "invoke" : "execute"}:${command}${input?.n !== undefined ? `/${input.n}` : ""}`);
      if (input?.hold === true) await new Promise((resolve) => (log().release = resolve));
      if (input?.delayMs !== undefined) await new Promise((resolve) => clock().setTimeout(resolve, input.delayMs));
      for (let i = 0; i < (input?.appends ?? 0); i++) stores().get("store")?.consume("AppendToStream");
      if (input?.throws === true) throw new Error("the stub invoke threw before it answered");
      // Ping { then: { waitMs, appends } } (SPEC-RT-003, timed faults): the further appends come waitMs after the answer,
      // on the clock, outside the invoke.
      if (input?.then !== undefined) {
        const later = new Promise((resolve) =>
          clock().setTimeout(() => {
            for (let i = 0; i < (input.then.appends ?? 0); i++) stores().get("store")?.consume("AppendToStream");
            resolve();
          }, input.then.waitMs ?? 0),
        );
        (log().pending ??= []).push(later);
      }
      return { status: "OK", body: input?.answer ?? {} };
    };
    return adapter;
  }
  adapter.setup = async () => {};
  adapter.teardown = async () => {};
  let armed = [];
  stores().set(key, {
    consume(operation) {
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
      });
    };
    // A timed fault is held with no deadline until the harness heals it.
    if (o.heal !== false)
      adapter.heal = async (arm) => {
        note(`heal:${key}=${arm.operation}/${arm.fault}`);
        for (const a of armed) if (a.operation === arm.operation && a.fault === arm.fault) a.remaining = 0;
      };
    if (o.observed !== false)
      adapter.firedFaults = async () => {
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
    note(`stop:${key}`);
    return [];
  };
  if (o.settle === true)
    adapter.settle = async () => {
      await Promise.all(log().pending ?? []);
      return true;
    };
  adapter.read = async (query) => {
    note(`read:${key}`);
    log().readHint = hint(query);
    return o.state ?? [];
  };
  return adapter;
}
