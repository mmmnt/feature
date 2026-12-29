# EXT-15 follow-up: the timed form for Redis Connection faults (draft)

**Flip request.** Agree the SPEC-ADPRDS-003 amendment in `adapters/redis/transport.feat` (this folder) at
`status agreed`, answering RT-Q1 to RT-Q3 as recommended below? It gives the Redis adapter's Connection faults the
timed form `for <n>ms`, exactly as SPEC-ADPKUR-002 and SPEC-ADPNEO-002 have it since 0.21.0. Status: **draft**, awaiting
the founder.

It applies on top of mmmnt/feature#50, which brings SPEC-ADPRDS-003 home (until reset only) and must merge first.

## What is asked, and why

flmnt asked (through its coordinator, 2026-12-29) that a spec step `fault cache Connection Partition for <n>ms` work at
the integration tier, as `fault graph …` and `fault store …` do. Today, after #50, the Redis catalog declares
`Connection: { Timeout: ["reset"], ConnectionReset: ["reset"], Partition: ["reset"] }`, so the harness refuses a timed
cache fault FAULT_UNSUPPORTED at preflight, before any effect.

## Domain delta

- Arm (timed): `fault({ operation: "Connection", fault, times: "reset", forMs })` arms the fault on the namespace's proxy
  `feat-<ns>-redis` with no deadline (`proxy.arm(fault, {})`).
- Heal: `heal(arm)`, which the harness calls `forMs` after the trigger answered, disarms the proxy. It is proxy-wide,
  which FAULT_OVERLAP already makes safe.
- Catalog: `Connection: { Timeout: ["reset", "for"], ConnectionReset: ["reset", "for"], Partition: ["reset", "for"] }`
  with `options.proxy`; empty without it (unchanged).
- Refusals: FAULT_UNSUPPORTED for `once` / `times <n>` (unchanged), for any fault without `options.proxy` (unchanged),
  for another operation (unchanged), and for `heal()` on a fault that declares no `for` (new, as Kurrent and Neo4j do).
- `reset()` still disarms everything, including a timed fault that has not healed yet.

## Already promised (not reopened)

- EXT-15 (founder 2026-12-17, "all questions agreed", flmnt decision 7ca718a9-4f22-505c-91db-de75aaad2776): the proxy
  option, the three Connection faults, R2 (a) no BrokerLoss, R3 (a) no TLS-through-proxy scenario.
- EXT-19 as re-anchored (founder 2026-12-29, flmnt decision 8d0d7813-a3c7-5ff7-903a-d8807a14fc09, Q1 "(a) Harness heals
  (Recommended)"): `for` counts from the trigger's answer; the harness heals by the adapter's `heal(arm)`; a timed fault
  on an adapter with no heal is FAULT_UNSUPPORTED.

## Already answered by this repository's rulings

- c7af7871 / TF-5: a catalog declares its counts, and an undeclared count is FAULT_UNSUPPORTED. `for` is declared,
  never implied.
- EXT-19 Q5: "Kafka, DynamoDB, KMS and Redis stay `reset` only until asked." This is that ask.
- The mechanism is SPEC-FPX-001's `arm` / `disarm`, already used by the Kurrent and Neo4j adapters. No library,
  harness, protocol, grammar or IR change.

## Open, with recommendations (one table, for a bulk reply)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| RT-Q1 | R1 (a) of 2026-12-17 reads "faults are armed until reset only, with no counted forms". Does `for` now join until reset? | (a) Yes, `for` only: `once` and `times <n>` stay refused, because the proxy reports bytes, not calls. This reverses the `for` half of R1 (a), which predates EXT-19. (b) Keep R1 (a): Redis stays until reset only, and flmnt cannot time a cache fault. | (a). It is the same heal the Kurrent and Neo4j adapters already use, and the reason against counts (no per-call scoping) does not apply to a duration. |
| RT-Q2 | Which Connection faults declare `for`? | All three share one heal (the proxy's disarm). Partition alone covers the one known consumer. | All three, as EXT-19 Q5 did for Kurrent and Neo4j. |
| RT-Q3 | Release. | The change touches only `@mmmnt/feat-adapter-redis` (the fixed group still moves every package). | A minor bump through a changeset, in the release after #50. |

## What changes on agreement

| Where | Change |
|---|---|
| `adapters/redis/transport.feat` | This folder's copy goes home at `status agreed`: amendment header, the `for` catalog, the heal enforce line, two timed scenarios (a timed partition healed after the answer; a timed fault on one namespace heals that path alone). The other scenarios are byte-identical to #50's. |
| `adapters/redis/src/index.ts`, `adapters/redis/fixtures/probe.mjs` | `build-sketch.patch` here: the catalog gains `for`, `heal(arm)` disarms the proxy, and the probe gains `:for<ms>`, `answer:<ns>` and `healed:<ns>` as SPEC-ADPKUR-002's probe has them. |
| `adapters/redis/README.md` | The timed form is documented. |
| `.changeset/` | `@mmmnt/feat-adapter-redis` minor. |

## FEATURES.md row (FEATURES.md is a local working file, so the row is staged here)

| **EXT-15b Redis timed Connection faults, `fault cache Connection … for <n>ms`** | The Redis adapter's Connection faults declare `for` with `options.proxy`; heal by `heal(arm)` (proxy disarm) `forMs` after the trigger answered; once and times stay refused. Requested by flmnt (coordinator, 2026-12-29) | EXT-15 7ca718a9; EXT-19 re-anchor 8d0d7813 | post-M6 | SPEC-ADPRDS-003 (amendment, draft, drafts/redis-timed-fault) | spec'd (draft) |

## Verification state

- Prototyped in a scratch worktree on #50's head (391adf4), with this folder's spec in place and `build-sketch.patch`
  applied: `feat lint` and `feat audit` at the integration tier report 0 errors for the spec (the draft-status notice
  only). Two runs of SPEC-ADPRDS-003 at the integration tier against Redis and Toxiproxy containers passed 13/13. The
  prototype is not committed.
