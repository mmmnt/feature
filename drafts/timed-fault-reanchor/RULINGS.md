# EXT-19 amendment, `for` counts from the trigger's answer: feature request and rulings workshop

Requested by flmnt for its FOW-4 timed-fault race (flmnt exploration 9d4c91a0-2740-53d1-a228-02e57f84300e). The flmnt
founder ruled on 2026-12-29, verbatim "Re-anchor `for` (Recommended)" (flmnt decision
e980a9f5-a6e0-515c-882b-ed02df4ff6ef): "In Feature, EXT-19's `for <ms>` now counts from the moment the scenario's
`when` invoke answers, not from the arm. The runtime arms the fault with no deadline and disarms it forMs after the
trigger returns. flmnt takes it with a Feature version bump."

Status: **AGREED** by the founder 2026-12-29 (flmnt decision 8d0d7813-a3c7-5ff7-903a-d8807a14fc09), verbatim: Q1 "(a)
Harness heals (Recommended)", Q2 "(a) Re-anchor everywhere (Recommended)", Q3 to Q5 "Agreed on all (Recommended)",
meaning Q3 (a), Q4 (b) and Q5 as recommended.

The amendments are home: SPEC-RT-003 (`packages/feat-runtime/harness-faults.feat`), SPEC-RPC-001
(`adapters/stdio-jsonrpc/transport.feat` and `schemas/feat-host-protocol.schema.json`), SPEC-FPX-001
(`adapters/fault-proxy/fault-proxy.feat`), SPEC-ADPNEO-002 and SPEC-ADPKUR-002 (`adapters/{neo4j,kurrent}/transport.feat`),
corpus exemplar #15, the grammar reference's `fault` row and ADR-0023's amendment "Timed faults count from the
trigger's answer". This file stays because those specs' headers cite it.

## The defect (why flmnt asked)

`packages/feat-runtime/src/harness.ts` arms each fault, notes `healedBy = now + forMs`, then runs `startCapture` on
every service (a Kurrent marker append, a Neo4j snapshot, a Redis snapshot), and only then invokes the trigger. The
owner's heal is scheduled from the arm: `@mmmnt/feat-fault-proxy` `arm()` runs `setTimeout(disarm, forMs)` once the
arm resolves. On a slow CI runner the capture start alone can eat most of a 1.5 s duration, so the product's write
arrives after the heal and the fault is never seen. The duration a spec writes is not the duration the product gets.

## Domain delta

- Arm (timed): `fault({ operation, fault, detail, times: "reset", forMs })` holds the fault with **no deadline**. No
  timer starts at the arm.
- Anchor: the trigger's answer. The harness notes the wall-clock moment the `when` invoke returns (Q3 for a
  deliver-only case), and schedules each timed fault's heal `forMs` later.
- Heal: at that moment the timed fault is healed (Q1 names who performs it). The capture window still stays open until
  every timed fault has healed (TF-2), now `answer + forMs`.
- Refusals, unchanged: FAULT_UNSUPPORTED (no `for` declared), FAULT_OVERLAP, MALFORMED_SYNTAX, INVALID_REQUEST
  (forMs with times or untilReset, or below 1), FAULT_NOT_CONSUMED (a timed fault that never fired).
- New refusal, if Q1 (a): a timed fault on an adapter that declares `for` but has no heal is FAULT_UNSUPPORTED at
  preflight, before any effect.
- `reset()` still disarms everything, a timed fault not yet healed included.

## Already promised (not reopened)

- flmnt e980a9f5: the anchor is the trigger's answer; the arm has no deadline; flmnt takes it with a version bump.
- TF-2 (the window waits for the heal), TF-3 (wall time, monotonic), TF-4 (`for <n>ms|s`, n >= 1), TF-5
  (FAULT_OVERLAP, FAULT_UNSUPPORTED), the IR shape (`times: "reset"` plus `forMs`), the Host Protocol version 2.

## Already answered by this repository's rulings

- ADR-0041 and EXT-19 Q3: the harness's timers run on the injected `Clock` (wall time by default), so SPEC-RT-003's
  scenarios advance a manual clock on the stub's events and never race wall time. The new heal timer joins it.
- Fault shape C (founder 2026-11-13): an optional field or method keeps the protocol at version 2.
- Owner ruling 15: a probe decides by events (`healed:<ns>`), with a fixed bound only for an absence.
- c7af7871 / TF-5: catalogs declare counts; `for` is declared, never implied by the array shape.

## What the ruling overturns, and what it leaves open

TF-1 (agreed 2026-12-19) reads "the arm carries `forMs` and the fault's owner heals it, not a harness timer", and
ADR-0023's amendment rejects "a harness timer with an adapter `heal(arm)` hook and a protocol `heal` method"
because "a spec host that settles inside `invoke` serves its stdin in order, so the heal request would queue behind
the very invoke it was meant to unblock". The ruling's "the runtime ... disarms it forMs after the trigger returns"
is that rejected harness timer. Its reason for rejection no longer applies, because the heal now follows the answer.
But the same fact has a consequence in the language: **a product that retries inside its own request can no
longer see the heal**, because nothing heals until the request answers. Corpus exemplar #15 ("the store is
unreachable for a moment and the retry lands": `for 1500ms`, then `response 202` and the event stored), the
grammar reference ("holds the fault on every call until that much wall time has passed since its arm was
acknowledged") and SPEC-RT-003's "a timed fault is armed with its duration, holds until it heals, and calls then
pass" (the stub's Ping waits 2000 ms *inside* the invoke, then appends ok) all describe that in-request retry.

## Open, with recommendations (one table, for a bulk reply)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| Q1 | Who performs the heal at `answer + forMs`. | (a) The harness, as the ruling words it: `FeatServiceAdapter` gains `heal?(arm)`, called on the injected clock `forMs` after the answer; fault-proxy's `arm()` loses `{ forMs }` and the Neo4j and Kurrent adapters heal by `proxy.disarm()` (proxy-wide, which FAULT_OVERLAP already makes safe); the Host Protocol gains an optional `heal { service, kind }` request, the stdio adapter arms a timed fault as `untilReset` and sends `heal` later. The ADR's rejected alternative becomes the design, with the new reason. A spec host must serve `heal` (flmnt's unit-tier host changes). (b) The owner keeps the timer, the harness only moves its start: `fault()` arms holding; a new adapter call `startHeals()` after the answer starts each owner's `forMs` timer; fault-proxy gains `startHeal()`; the protocol gains an optional `startHeals { service }`. TF-1 stands, but every owner still needs a new entry point, and the window wait duplicates each owner's timer. | (a). It is what the ruling says, there is one timer instead of one per owner, and the queuing objection is gone. |
| Q2 | Exemplar #15, the grammar text and SPEC-RT-003's in-invoke scenarios describe a product that retries inside its request. | (a) Re-anchor everywhere: the exemplar's product answers 202 having queued the write, and the event lands after the heal (eventual; awaitConvergence settles it). The grammar's sentence changes to "since the trigger answered". SPEC-RT-003's two in-invoke wait scenarios are rewritten so the further appends come after the answer (the stub appends on the clock's advance, outside the invoke). In-request retry is no longer specifiable with `for`; `times <n>` still covers "fails n times, then the retry lands". (b) Keep both anchors with a language change, `for <n>ms` (from the answer) and `for <n>ms from arm` (today's): a grammar, IR, protocol and lint change for no consumer. | (a). The only consumer needs the answer anchor, and `times <n>` covers the in-request retry by count. |
| Q3 | The anchor when the case has no `when`. | A case triggered by `deliver` has no invoke. (a) The last delivery's answer (the trigger step that ends last). (b) FAULT_UNSUPPORTED for a timed fault in a deliver-only case. | (a): the anchor is "the trigger has answered", whichever form the trigger takes. |
| Q4 | A trigger that throws (host crash, timeout) before it answers. | (a) Anchor at the moment it threw, heal on schedule, then report the error. (b) Skip the heal; `reset()` disarms it at teardown. | (b): the case has already failed; the next reset disarms, as for every fault. |
| Q5 | Release. | The adapter-kit interface (`heal?`), the protocol (`heal`) and fault-proxy's `arm` signature change. | Minor bumps (all 0.x): feat-types, feat-runtime, feat-fault-proxy, feat-adapter-neo4j, feat-adapter-kurrent, feat-adapter-stdio-jsonrpc, and feature for the regenerated suites. No grammar, parser or IR change. |

## What changes on agreement (under the recommendations)

| Where | Change |
|---|---|
| `docs/adr/ADR-0023-adapter-interface-v2.md` | A dated item "Timed faults count from the trigger's answer" citing e980a9f5 verbatim; the TF-1 (b) rejection moves to the decision with the new reason; a new rejected alternative records the owner-timer-with-start-signal (Q1 (b)) and the second anchor (Q2 (b)). Entry in `docs/adr/README.md`. |
| `docs/grammar-reference.md` | The `fault` row: "until that much wall time has passed since the trigger answered (the `when` invoke, or the last delivery), and then it is healed". |
| `corpus/given-fault/given-fault.feat` | Exemplar #15's timed scenario re-anchored (Q2 (a)); its IR is unchanged. |
| SPEC-RT-003 `packages/feat-runtime/harness-faults.feat` | Amendment items 3 and 4: arm with no deadline; heal `forMs` after the answer by `heal(arm)` on the injected clock; the window waits until `answer + forMs`; a timed fault on an adapter with no `heal` is FAULT_UNSUPPORTED. The four timed scenarios' `calls` gain the order `... invoke:Ping consume:... heal:store=...`, with the stub's further appends moved after the answer. |
| SPEC-RPC-001 `adapters/stdio-jsonrpc/transport.feat` + schemas | Optional `heal { service, kind }`; a timed arm goes as `untilReset`; `forMs` leaves the `fault` request (or stays as a deprecated field the adapter never sends). |
| SPEC-FPX-001 `adapters/fault-proxy/fault-proxy.feat` + README | `arm(fault, detail?)` only; the timed scenarios arm, send, `disarm`, send. The pending-heal and cancel scenarios go. |
| SPEC-ADPNEO-002, SPEC-ADPKUR-002 | `heal(arm)` disarms the proxy; the `for1500` script step becomes `fault:<ns>:Connection.Partition:for1500 create ... answer:<ns> healed:<ns> create ...`, the heal driven after an `answer` step. |
| `packages/feat-runtime/src/harness.ts`, `packages/feat-types/src/index.ts`, the adapters | As above. |

## Verification state

- Built under the recommendations, as the table above says; the specs stay `status agreed`, and tooling records built
  and verified.
