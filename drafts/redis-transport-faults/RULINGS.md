# EXT-15 Redis transport faults: rulings workshop (draft)

Drafts here: adapters/redis/transport.feat + contract (SPEC-ADPRDS-003, new); adapters/redis/observe.feat
(SPEC-ADPRDS-001 amended); feat.config.change.patch.

## Already promised
- flmnt asked for Connection faults through @mmmnt/feat-fault-proxy: EXT-15, its issue #324. It gates HLT-001's
  silent-cache file (195f56e5, 76a2a465 "accept built cap") and SRV-005's subgraph_silent_cache.feat (8fd70556,
  `fault cache Connection Partition until reset`).

## Already answered (not reopened)
- SPEC-ADPRDS-001 refused server-wide fault settings because they fault every namespace. The per-namespace proxy
  (SPEC-FPX-001, agreed) answers that objection, as it does for Kurrent and Neo4j.
- a5634942: open it on the established path.

## Open, with recommendations
| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| R1 | Catalog Connection {Timeout, ConnectionReset, Partition} `until reset` only | Counted transport faults would need the proxy to count calls on a pipelined protocol | `until reset` only |
| R2 | No BrokerLoss (no `container` option) | Stopping the shared Redis faults every namespace | Leave it out |
| R3 | TLS through the proxy | flmnt's Redis is TLS-only; TLS passes through, so the certificate must name the proxy host (flmnt's side) | No Feature scenario; flmnt configures its cert |

## Verification state
- Lint clean at both tiers. NOT yet run on a real Redis + Toxiproxy (no containers until the coordinator's slot):
  node-redis's error under each toxic, and how a Toxiproxy timeout surfaces, are drafted, not observed.

## Lane L30, 2026-12-17
- flmnt ruling ffe633bf (the founder, 2026-12-17) opened EXT-15 as a host-only lane in Feature. It is not a flip of
  these drafts: SPEC-ADPRDS-003 stays `draft`, and SPEC-ADPRDS-001 on main stays `agreed` until the founder flips the
  amendment here.
- Re-checked on main d9cf6ff with the drafts placed and the config patch applied (then removed): `feat lint` 0 errors
  at the spec tier (52 specs); at the integration tier SPEC-ADPRDS-003 adds 0 errors (8 specs; the 29 OPTIONAL_UNSTATED
  errors are the pre-existing ones in the agreed dynamodb, kafka, kms, kurrent and neo4j transport and broker-loss
  specs); `feat audit` 0 errors at both tiers. The amendment's diff against main's observe.feat is the header note,
  the status, the construct's catalog sentence and option list, the FAULT_UNSUPPORTED enforce line and one scenario
  name; its contract is unchanged.
- The flip question: agree SPEC-ADPRDS-003 and the SPEC-ADPRDS-001 amendment with R1 to R3 as recommended?
