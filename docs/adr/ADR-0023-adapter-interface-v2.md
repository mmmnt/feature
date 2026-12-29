# ADR-0023 — Adapter interface v2: observation modes, the scenario clock, fault injection

Status: Accepted (founder, 2026-11-09: "agreed"; "put the ADRs in the repo"). Built; see the amendments below.

Tier bindings are ADR-0024. `DESIGN.md` (untracked, in `drafts/adapter-interface/`) carries the evidence and the full interface; it is not part of this record.

## Context

Feature's adapters were written for one environment each. Founder rulings of 2026-11-09
(79123645, 473acc1d) ask that every product adapter serve a **query** observation as well as a
**diff** one, that **faults** be injectable (logical at both tiers, transport at the integration
tier), and that **`clock at`** reach adapters. The v0.1.47 audit found: `has` already maps to
`stopCapture` (diff) and `contains` to `read` (state), but nothing declares which an adapter serves
and `read` is always called with `{}`; INV-6 makes `has` mandatory for every service, so diff is never
optional; `clock at` reaches no adapter although the grammar says the handler adapter honours it; and a
`fault` line in `given:` parses today as silent freeform context.

## Decision

**D1 — Observation modes, no grammar change.** `has` is the diff mode, `contains` the state mode.
Adapters gain an optional `observes: { diff: "native" | "snapshot", state: boolean }` and `read(query)`
receives a hint `{ expect: [{ type, key? }] }` built from the predicted records' literal fields (a
hint: the adapter may narrow, may return a superset, never fewer). An adapter that declares nothing is
`{ diff: "native", state: true }`. The harness refuses, before any effect, a `contains` on a service that
does not serve state: `MODE_UNSUPPORTED`, a configuration error (`HarnessConfigurationError`,
"Configuration error (exit 2)"). Diff cannot be refused: every adapter has `stopCapture` and INV-6 puts
`has` on every service; a store with no change feed serves diff by comparing snapshots and says so
(`snapshot`), and the evidence bundle records it.

**D2 — The clock hook (ruling 1: via `setClock`, as drafted).** Optional `setClock(clock: string | null)`
on response and service adapters, delivered on every case after the resets (a null when the case has no
`clock at`). A case with `clock at` against a response adapter lacking it is `CLOCK_UNSUPPORTED`. The
handler adapter honours it by passing `{ clock: { now, iso, frozen } }` as the handler's third argument,
never by patching `Date`; the instant must carry a zone designator (`INVALID_CLOCK` otherwise).

**D3 — Faults (ruling 3: `fault` is reserved inside `given:` in `feat 1.0`).** New `given:` line
`fault <service> <Operation> <Fault> [{ json }] [once | times <n> | until reset]`. A line that is
exactly `fault` or begins `fault` plus a space or tab is a fault line: well-formed ones land in
`given.faults`, any other is `MALFORMED_SYNTAX`, never freeform; `faults`, `faultline` are not
reserved. The version stays 1.0 because no existing line in the repo is affected and the old behaviour
(silently ignoring a fault) is a defect, not a contract. Adapters optionally declare `faults` (a catalog
operation -> fault names) and implement `fault(arm)` (and may implement `firedFaults()`). The harness
arms after seeds and executes, before the capture window, in written order; the adapter's own
instrumentation is never faulted; `reset()` disarms. A fault is a precondition, never an assertion: the
scenario predicts the system's reaction with the existing forms, and an armed fault that was not
consumed is a violation (`FAULT_NOT_CONSUMED`; exempt and recorded `unobserved` when the adapter
cannot see consumption). A fault the binding does not offer is `FAULT_UNSUPPORTED` before any effect.
Transport faults live under the pseudo-operation `Connection`, hold until reset, are offered only by
integration bindings, and are implemented by the product adapter through one shared Toxiproxy-based
library (plus container control for broker loss), never by a service of their own.

## Consequences

- Additive for every adapter and spec that exists: all new members are optional, an undeclared adapter
  keeps both modes, a case without `clock at` or `fault` changes nothing but a `setClock(null)` that
  adapters without the hook never see.
- A `contains` mistake, an unsupported `clock at`, and an unavailable fault all become failures before
  the case runs, with a message naming the service and what to change.
- Language change: the `fault` line (four layers: grammar reference, `corpus/given-fault`, parser/IR,
  corpus re-validated). SPEC-CORE-001 is amended (composition with the ADR-0022 amendment in DESIGN.md).
- Snapshot-diff services cannot prove "nothing happened" against a write undone inside the window; the
  evidence marks them.
- The product adapters inherit a concrete contract: declare `observes`; implement `peekCapture` and,
  only where truthful, `settle`; keep faults and observation on separate connections.
- Truthful `settle` is not universal: memory yes; fs and stripe no (SPEC-ADPFS-001, SPEC-ADPSTR-001
  state why). The harness keeps the ceiling for an adapter that answers false.

## Rejected alternatives

- **D1: new prediction keywords (`queries [...]`, `diff [...]`).** Grammar growth for something
  `has`/`contains` already express, and every existing spec would have to say which.
- **D1: a capability bag negotiated at run time (`supports("diff")`).** Lets an adapter change its
  answer between cases; a static declaration is auditable and goes in the evidence.
- **D1: let `diff: false` exist.** INV-6 requires `has` on every service, so such a service could never
  be predicted.
- **D1: make the mode a config key on the service.** A project could claim a mode the adapter lacks.
- **D1: pass the predicted records to `read` as a filter the adapter must apply.** Moves matcher
  semantics (`any uuid`, regex) into every adapter.
- **D2: patch the global `Date`/use fake timers in the harness.** Leaks into every adapter in the
  process and into the code under test unconditionally.
- **D2: a clock argument on `reset()`.** Response adapters have no `reset()`; two mechanisms.
- **D2: silently ignore `clock at` where unsupported.** A passing test that tested nothing.
- **D3: `feat 1.1` for the new line.** A version bump for a prefix no file uses; the cost falls on every
  project for a change that affects none.
- **D3: leave `fault ...` freeform when it does not match.** That is the defect: a typo in a
  precondition would silently become a comment and the scenario would pass untested.
- **D3: fault as a `when:`-like stimulus or a `predict` line.** A fault is neither the trigger nor an
  observed effect; as a precondition it composes with every trigger and keeps INV-9.
- **D3: a `faults:` block in config.** Hides a per-scenario precondition from the spec.
- **D3: transport faults through a pseudo-service.** `INCOMPLETE_PREDICTION` would force `has []` on a
  service with nothing to capture.
- **D3: build our own fault proxy.** Toxiproxy exists and is the standard instrument.
- **D3: logical faults by wrapping the product client inside the system under test.** Requires the
  system to cooperate and does not exercise the real client at the integration tier.

## Amendments by later rulings (2026-11-09)

Each item is checked against the repository history. Sift ruling ids (c7af7871, 18b625af, a59656b7,
58a4ac88, 0026e0ea) are not themselves commits; where a commit message does not cite the id, the
implementing commit is named and the id is cited from FEATURES.md.

- **Ruling c7af7871** (cited in a30fc08, 76c33e5 and the adapter commits):
  - Catalogs declare counts: an adapter's fault catalog names, per fault, which of `once`, `times`,
    `reset` it accepts (an array declares all three); a fault outside the catalog or armed with an
    undeclared count is `FAULT_UNSUPPORTED`. Built in a30fc08 (SPEC-RT-003 amended).
  - Integration (transport) faults are `until reset` only. Built in the adapter commits that cite
    c7af7871, e.g. fd4d845 (Kurrent); HEAD `adapters/kurrent/transport.feat` refuses a Connection
    fault armed with any other count.
  - The runner derives the namespace: one per spec file, from its path. Built in 7fedf88
    (SPEC-RT-006, cites 58a4ac88; c7af7871 not cited there).
  - Kafka uses the Confluent client (`@confluentinc/kafka-javascript` 1.11.0). Built in 65aa5e1.
  - BrokerLoss is serial: it runs in the serial pass after the parallel one. Built in e547150 and
    fd4d845, on the serial pass from 51552e8.
  - The fault-proxy library uses `toxiproxy-node-client` 4.1.0. Built in 76c33e5.
- **Rulings 18b625af and a59656b7** (cited in FEATURES.md, not in a commit message): the stdio
  adapter's `setup` sends `protocol: 2` and the namespace, and requires an echo `{protocol,
  namespace}`; the namespace matches `^s[0-9a-f]{12}$`; a wrong echo is `PROTOCOL_MISMATCH` or
  `NAMESPACE_NOT_HONOURED` before any case. Built in e114614 (SPEC-RPC-001) and 0dcd910
  (SPEC-RPC-002, pins protocol 2); the pattern is in 7fedf88.
- **"Namespace timing A"**: the response adapter's namespace is checked after the case's invoke and
  before the predictions; a service adapter's at setup. Built in 59acb9d (SPEC-RT-006 amendment).
- **"Fault shape B"**: the stdio adapter maps the harness arm onto the protocol's fault request with
  `kind = operation.fault`; its catalog declares only `once` and `times n`; a reset count or a
  detail is refused. Built in 69d9e62 (SPEC-RPC-001 amendment).
- **"Fault shape C"** (founder ruling 2026-11-13, "Fix in Feature (Recommended)", superseding shape
  B): the protocol's fault request gains optional `untilReset` and `detail` (exclusive with `times`
  for the former); the stdio adapter carries both and offers its catalog as declared. Protocol
  version stays 2. Built in the SPEC-RPC-001 amendment that cites it.
- **"RPC-002 A"**: one spec host per spec file, shared by the response and service roles. Built in
  0dcd910.
- **FPX "reset defaults upstream" and "listen= follows traces"**: in the fault-proxy library,
  ConnectionReset defaults to the upstream stream; the probe's `listen=` value follows the traces.
  Built in 76c33e5 (`adapters/fault-proxy/fault-proxy.feat`).
- **Product rulings**, each built in the commit named:
  - Kurrent `$tb` A (the capture drops the server's own `$metadata {"$tb": n}` after a soft delete)
    and Kurrent secure dev node: 1996908.
  - Kafka two-broker B: 65aa5e1; f0a69a2 later gave broker 2 a direct listener.
  - Neo4j both A: fe6399a; Neo4j firedFaults `orderId=zz`: f9d374c.
  - KMS `INSERT:k1`: f06f87b.

## Amendment: timed faults (2026-12-20)

Agreed by the founder 2026-12-20, verbatim "agreed" (EXT-19's drafts, Q1 to Q8 as recommended, Q2 INVALID_REQUEST),
on the flmnt rulings TF-1 to TF-8 (flmnt founder 2026-12-19, "agreed").

- **Timed faults** (flmnt FD-3 (a), decision 0756b6f6; TF-1 to TF-5, agreed 2026-12-19): a fault line may end
  `for <n>ms` or `for <n>s` (`n` an integer ≥ 1). This fourth count is exclusive with `once`, `times <n>` and
  `until reset`; anything else after `for`, or `for` beside another count, is `MALFORMED_SYNTAX` (TF-4). The IR is
  `times: "reset"` plus `forMs` (milliseconds). A catalog declares it with the count word `for`; the array shape of a
  catalog entry never declares it. The arm carries `forMs`, and the owner of the fault heals it once that much
  monotonic wall time (TF-3) has passed since the arm was acknowledged: a spec host by a deadline, fault-proxy by a
  timed arm the product adapter calls (TF-1). The harness keeps the capture window open until every timed fault has
  healed (TF-2), and `reset()` still disarms everything. A timed fault is consumed when it fired at least once; an
  adapter without `firedFaults()` stays exempt. A timed fault beside any other fault on the same service and
  operation in one case is `FAULT_OVERLAP`, at lint (SPEC-ANL-002) and at preflight (SPEC-RT-003); a fault an
  adapter cannot time is `FAULT_UNSUPPORTED` (TF-5). The Host Protocol's `fault` request gains optional `forMs`,
  exclusive with `times` and `untilReset`; the version stays 2. This amends ruling c7af7871's "Integration
  (transport) faults are `until reset` only": a transport fault may declare `reset` and `for`, and still never
  `once` or `times`. BrokerLoss stays `reset` only.

Rejected for timed faults:

- **A harness timer with an adapter `heal(arm)` hook and a protocol `heal` method** (TF-1 (b)). A spec host that
  settles inside `invoke` serves its stdin in order, so the heal request would queue behind the very invoke it was
  meant to unblock, and the fault would never heal while the system retried.
- **The scenario clock** (`clock at`, ADR-0041's injected clock for the protocol's own timers) as the measure of the
  duration (TF-3 (b)). `clock at` freezes the scenario clock, so the fault would never heal; the product's own retry
  waits are wall time.
- **ISO 8601 durations** (`PT1.5S`, TF-4 (c)): too heavy for one line. **`ms` only** (TF-4 (b)): `s` costs one branch
  and reads better for longer outages.
- **`reset()` heals a timed fault silently when the case ends first** (TF-2 (b)): it makes `for` indistinguishable
  from `until reset` in a fast scenario. **A `FAULT_NOT_HEALED` violation** (TF-2 (c)): it fails the case for
  something the harness can simply wait out.
- **A per-fault heal in fault-proxy** (TF-5 (b)): more library, and no consumer needs two faults on one path.
  **Allowing the overlap and documenting it** (TF-5 (c)): an `until reset` fault would end silently at the heal.


## Amendment: timed faults count from the trigger's answer (2026-12-29)

Requested by flmnt for its FOW-4 timed-fault race: the flmnt founder ruled on 2026-12-29, verbatim "Re-anchor `for`
(Recommended)" (flmnt decision e980a9f5-a6e0-515c-882b-ed02df4ff6ef): "In Feature, EXT-19's `for <ms>` now counts from
the moment the scenario's `when` invoke answers, not from the arm. The runtime arms the fault with no deadline and
disarms it forMs after the trigger returns. flmnt takes it with a Feature version bump." Agreed by the founder
2026-12-29 on the workshop `drafts/timed-fault-reanchor/RULINGS.md` (flmnt decision
8d0d7813-a3c7-5ff7-903a-d8807a14fc09), verbatim: Q1 "(a) Harness heals (Recommended)", Q2 "(a) Re-anchor everywhere
(Recommended)", Q3 to Q5 "Agreed on all (Recommended)".

Why: the harness armed each fault, then ran `startCapture` on every service, and only then invoked the trigger, while
the owner's heal ran from the arm. On a slow runner the capture start alone could eat most of a 1.5 s duration, so
the product's write arrived after the heal and the fault was never seen: the duration a spec wrote was not the
duration the product got.

- **The anchor is the trigger's answer.** A timed fault is armed with `forMs` and held with **no deadline**. Once the
  trigger has answered (the `when` invoke returned, or, for a case triggered by deliveries, the last delivery returned:
  Q3 (a)), the harness heals it `forMs` later on its injected clock (ADR-0041's shape, wall time by default). The
  capture window stays open until every timed fault has healed (TF-2), now `answer + forMs`.
- **The harness heals** (Q1 (a)). This supersedes TF-1's "the fault's owner heals it, not a harness timer":
  `FeatServiceAdapter` gains the optional `heal?(arm)`, called with the arm `fault()` received. A timed fault on an
  adapter with no `heal()` is `FAULT_UNSUPPORTED` at preflight, before any effect, whatever its catalog declares.
  `@mmmnt/feat-fault-proxy`'s `arm(fault, detail?)` loses `{ forMs }` and keeps no timer; the Neo4j and Kurrent
  adapters heal by `proxy.disarm()` (proxy-wide, which `FAULT_OVERLAP` already makes safe). The Host Protocol gains the
  optional request `heal { service, kind } -> {}`, and `forMs` leaves the `fault` request: the stdio adapter arms a
  timed fault as `untilReset` and sends `heal` later. The protocol stays at version 2 (fault shape C: the adapter
  sends `heal` only for a timed fault, which needs `for` in the configured catalog).
- **A trigger that throws heals nothing** (Q4 (b)): the case has already failed, and the next `reset()` disarms the
  fault, as it does every fault.
- **Re-anchored everywhere** (Q2 (a)): the grammar reference's `fault` row, corpus exemplar #15 and SPEC-RT-003's
  scenarios now describe a product that answers and lands its write after the heal. A product that retries inside its
  own request can no longer see the heal, so it is not specifiable with `for`; `times <n>` states "fails n times,
  then the retry lands" by count. No grammar, parser or IR change.
- **Release** (Q5): a minor bump of the one fixed version every package shares (all 0.x).

The rejected alternative "A harness timer with an adapter `heal(arm)` hook and a protocol `heal` method" of the
timed-faults amendment is now the decision. Its reason for rejection, that a spec host serving its stdin in order
would queue the heal behind the very invoke it was meant to unblock, no longer applies: the heal is sent only after
that invoke has answered.

Rejected for the re-anchor:

- **The owner keeps the timer and the harness only moves its start** (Q1 (b)): `fault()` arms holding, a new adapter
  call `startHeals()` after the answer starts each owner's `forMs` timer, fault-proxy gains `startHeal()` and the
  protocol `startHeals { service }`. TF-1 would stand, but every owner still needs a new entry point, and the window
  wait would duplicate each owner's timer: one timer per owner instead of one.
- **Two anchors**, `for <n>ms` from the answer and `for <n>ms from arm` (Q2 (b)): a grammar, IR, protocol and lint
  change for no consumer; the only consumer needs the answer anchor, and `times <n>` covers in-request retry.
- **`FAULT_UNSUPPORTED` for a timed fault in a delivery-triggered case** (Q3 (b)): the anchor is "the trigger has
  answered", whichever form the trigger takes.
- **Anchoring at the moment a trigger threw and healing on schedule** (Q4 (a)): the case has already failed, and a heal
  after the failure only delays its report.

## Amendment: a write-unavailable graph fault (2026-12-27)

Agreed by the founder 2026-12-27: EXT-20's drafts, WF-1 to WF-7 as recommended, verbatim "agreed on all" (flmnt
decision 64bb4225), and WF-8 "Create o1 and o2 (Recommended)" and WF-9 "Bound by armTimeoutMs (Recommended)" (flmnt
decision 9362aa9e). The workshop is `drafts/write-fault/RULINGS.md`.

- **`Write.Unavailable` on the Neo4j adapter** (flmnt FD-9 (ii), the flmnt founder 2026-12-27, verbatim "(ii) New
  Feature EXT", flmnt decision cc1c5773-c480-5767-b49b-5bf0ba9ceeed): with `options.writeFault`, the adapter's
  catalog gains `Write: { Unavailable: ["reset"] }`. Armed, every transaction that writes in the namespace (creates,
  changes or deletes a node carrying `ns_<ns>`, assigns or removes that label, creates or deletes a relationship with
  a namespaced end) is refused by the server at commit, and nothing of it is stored; every read answers; another
  namespace's writes commit. The mechanism is a before-commit trigger of APOC Core that the adapter installs, scoped
  by its condition to the namespace label (SPEC-ADPNEO-006). The arm and the reset are decided by evidence (owner
  ruling 15): a probe write the server refuses, then one it accepts, each bounded by `armTimeoutMs`. The fault takes
  no detail and declares no count but `reset`. No grammar, IR or Host Protocol change: the fault line is
  `fault <service> Write Unavailable until reset`, which the grammar already admits (the operation and the fault are
  the adapter's vocabulary).
  An arm the server never confirms within `armTimeoutMs` is `FAULT_ARM_TIMEOUT`, raised after the adapter removes
  the trigger (WF-4); a reset whose probe write is still refused after `armTimeoutMs` is `FAULT_ARM_TIMEOUT` naming
  reset (WF-9). The refusal the system sees is the server's `Neo.ClientError.Transaction.TransactionHookFailed`, a
  client error; the fault promises "refused by the server, nothing stored" and no error class (WF-3).

Rejected for the write-unavailable fault:

- **The adapter declares READ access mode.** Access mode is the client's declaration on its own driver. The adapter
  owns only its instrument driver; the system's driver is the system's. Nothing the adapter sets on its session
  reaches the system's transactions.
- **A Bolt-aware proxy that refuses BEGIN or RUN without `mode: "r"`.** Two reasons, each enough. (1) A client does
  not have to declare its reads: the Rust driver flmnt pins (neo4rs 0.9.0-rc.11) sends `Graph::execute` as
  `Operation::Write`, with BEGIN's mode `"w"` by default, and flmnt reads through `execute`; the proxy would refuse
  the reads the fault must leave answering. Classifying by the Cypher text instead is a Cypher parser in a proxy.
  (2) The consumer's Bolt is TLS (`bolt+s://`, `server.bolt.tls_level=REQUIRED`): a proxy that reads messages must
  terminate TLS with a certificate the system trusts. Toxiproxy passes TLS through because it never reads a byte.
- **Server-side read-only.** `ALTER DATABASE ... SET ACCESS READ ONLY` is Enterprise Edition (Operations Manual 5,
  "Alter databases"). `server.databases.read_only` is a dynamic setting, but the only runtime setter,
  `dbms.setConfigValue`, is Enterprise Edition (Operations Manual 5, procedures); on Community it takes a restart,
  during which reads fail too. And a database-wide switch reaches every namespace: Community has one user database.
- **Holding a lock the system's writes wait on.** The default lock acquisition timeout is unbounded, so the write
  hangs instead of failing; the adapter's README already declines lock faults for that reason.
- **A property-existence or property-type constraint on the namespace label.** Either would refuse any write in the
  namespace, but both are Enterprise Edition; Community has uniqueness constraints only, which refuse one value
  (`UNIQUE_CONSTRAINT_VIOLATION`, the alternative flmnt's founder rejected as (i)).
- **The adapter delegates the fault to the system's spec host,** which then refuses its own graph writes. The graph
  would not be refusing anything: it is the unit tier's imitation, run at the integration tier.
- **Detecting the trigger capability and declaring the fault silently when present.** A spec's meaning would depend
  on the server it happened to meet. The option is explicit, and setup refuses it when the server cannot honour it.
