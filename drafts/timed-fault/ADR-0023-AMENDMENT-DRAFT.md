# ADR-0023 amendment (agreed) — timed faults, `for <n>ms` / `for <n>s`

Status: agreed by the founder 2026-12-20, verbatim "agreed" (Q1 to Q8 of RULINGS.md as recommended, Q2 INVALID_REQUEST). Requested by flmnt as EXT-19 (flmnt issue #560). The flmnt founder agreed the rulings TF-1 to TF-8 on
2026-12-19, verbatim "agreed" (the TF-n of flmnt `docs/drafts/timed-fault/README.md`), on top of flmnt decision
0756b6f6 (FD-3 (a), the form `fault graph Connection Partition for <duration>`). At build, the item below is appended to ADR-0023's
"Amendments by later rulings" and the index line for ADR-0023 gains "timed faults".

## The amendment item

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

## Rejected alternatives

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
