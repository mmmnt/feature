# After a heal, wait for the work the system still has scheduled: the post-heal settle (draft)

**Flip request.** Agree SPEC-RT-018 (`packages/feat-runtime/harness-post-heal-settle.feat`), SPEC-ANL-003
(`packages/feat-analyze/lint-settle-after-heal.feat`) and the SPEC-RPC-001 amendment
(`adapters/stdio-jsonrpc/transport.feat`), all in this folder at `status draft`, answering PS-Q1 to PS-Q5 as
recommended below? Status: **draft**, awaiting the founder.

## The gap (verified against this repository at e59fc81)

A consumer runs a system under test that retries on its own backoff (1 s, 2 s, 4 s) after it has answered: a write
whose graph fold fails answers 503, and "the fold lands once the graph answers again, with no retry from the client".
The scenario declares a timed graph fault (`for <n>ms`). At the integration tier the stores are the Neo4j and Redis
adapters and the response is a stdio host; the case fails with the predicted records MISSING. At the unit tier, where
the stdio host is also every store, it passes.

What the source says:

- `packages/feat-runtime/src/harness.ts:520-531`: once the trigger has answered, each timed fault is healed by its
  adapter's `heal(arm)` `forMs` later on the injected clock, and the harness awaits every heal. Then, with nothing in
  between, `harness.ts:533` runs `awaitConvergence(...)` and `harness.ts:535-536` runs `stopCapture()` on every
  service. (The reported `dist/harness.js` lines 440-455 and 536-618 of 0.21.0 are these and `awaitConvergence`; the
  source lines are cited here because `dist/` is not in the repository.)
- `harness.ts:618-628` (`awaitConvergence`): only services declared `eventual` are waited for; with none,
  `mode: "none"` returns at once. Graph and cache are `strong` in the consumer's config, so nothing waits.
- Even declared `eventual`, `harness.ts:632-643` (the ADR-0021 fence) returns as soon as every eventual adapter's
  `settle()` answers true:
  - Neo4j, `adapters/neo4j/src/index.ts:702-715`: true once `SHOW TRANSACTIONS` lists no transaction but the
    instrument's own (`quiet()`, `:694-700`). A retry waiting on a timer in another process has no transaction.
  - Redis, `adapters/redis/src/index.ts:450-452`: true whenever a capture window is open.
  ADR-0021 states this boundary itself (flmnt 9bb31925): "Writes a system starts after its handler returned are
  outside any fence." The fence vouches for visibility of what was written, not for what the system will write.
- Unit tier: the stdio service role's `stopCapture()` (`adapters/stdio-jsonrpc/src/adapters.ts:153-155`) is a
  `stopCapture` request to the host, and its `settle()` (`:157-159`) is the host's own answer, so a host that waits for
  its runner before answering hides the gap. That waiting is the consumer host's behaviour, not something the
  protocol asks for: it is why the unit tier passes, and nothing guarantees it.

The report is confirmed. One addition it did not mention: the Host Protocol already has a `settle` method
(`schemas/feat-host-protocol.schema.json`, `requests.settle`, params `{ service }`), but the harness sends it only to
a service role inside `awaitConvergence`, and the response role (`StdioResponseAdapter`, `adapters.ts:88-105`) has no
settle at all. Nothing in the harness asks the process that runs the system anything after the trigger.

## Domain delta

- **Declare** (config, per tier): `response.settleAfterHeal`: a whole number of milliseconds (the bound), or `false`
  (the system schedules nothing after it answers). Absent is allowed by the schema and caught by lint.
- **Settle** (harness, SPEC-RT-018): in a case with at least one timed fault, under a declared bound, once every heal
  has answered, the harness calls the response adapter's `settle(boundMs)` once, raced against the same bound on the
  injected clock, then runs `awaitConvergence` and `stopCapture` as today.
  - true: continue.
  - false, or no answer within the bound: violation **SETTLE_TIMEOUT**, naming the response adapter. The case fails;
    the window still closes and every other violation is reported with it.
  - the adapter's settle rejects with code SETTLE_UNSUPPORTED (a stdio host that answers "method not found"):
    violation **SETTLE_UNSUPPORTED**, naming the response adapter and the host command.
- **Refuse** (preflight, before any effect): a declared bound with a response adapter that has no `settle()`:
  HarnessConfigurationError **SETTLE_UNSUPPORTED**, service `response`.
- **Lint** (SPEC-ANL-003): a scenario with a timed fault, under a config that has a response and declares no
  `settleAfterHeal`: finding **SETTLE_UNDECLARED**, an error (PS-Q3), once per scenario, at its first timed fault.
- **Wire** (SPEC-RPC-001 amended): `settle` params become `{ service, boundMs? }`; `boundMs` (integer >= 1) is valid
  only with `service: "response"`. For the response role the host answers `{ settled: true }` once nothing is in
  flight or scheduled, `{ settled: false }` once the bound has passed, and answers within the bound either way. The
  stdio response role gains `settle(boundMs)`. Protocol version stays 2. The patch is `schemas.change.patch` here.
- **Unchanged**: a case with no timed fault, a config that declares `false` or nothing (the runtime asks nothing; lint
  speaks for the undeclared case), every store adapter, `awaitConvergence`, the heal itself, the grammar and the IR.

## How it composes

- **With EXT-19's heal ordering.** The heal timers and `heal(arm)` calls are unchanged. The settle request is sent
  only after every heal has answered (`Promise.all` over the heals, then settle), so on a host that serves its stdin
  one request at a time it never queues behind or ahead of a heal, and the harness sends that host nothing else while
  it is outstanding. ADR-0023's old objection to a protocol request after the trigger ("the heal request would queue
  behind the very invoke it was meant to unblock") does not arise: the invoke has answered.
- **With awaitConvergence.** They answer different questions and run in sequence. The response settle asks "has the
  system stopped producing?"; a store's settle (ADR-0021) asks "is what it produced visible?". Settle first, then the
  convergence wait for eventual services, then `stopCapture`. The two bounds are separate: the worst case is
  `answer + max(forMs) + settleAfterHeal + max(convergenceTimeout)`. The response settle never consumes the
  convergence ceiling.
- **With the shared host connection.** `HostConnection` keeps one request outstanding at a time and ends the host
  when a request outlives its timeout (`adapters/stdio-jsonrpc/src/host.ts:84-123`). The adapter sends the settle with
  a request timeout of at least `boundMs`, and the host must answer within the bound. A host that stays silent past
  the bound fails the case with SETTLE_TIMEOUT; its next request (at the unit tier, `stopCapture`) waits behind the
  silent settle until the exchange timeout ends the host, which fails loudly (HOST_TIMEOUT / HOST_ENDED). It is never
  a pass.
- **With the unit tier.** When the stdio host is every store too, the same settle reaches the same host; the host
  answers once its runner is idle, so the unit tier stops depending on an undocumented wait inside `stopCapture`.
- **With EXT-18 (drafts/host-conformance, SPEC-KIT-001).** Its checks are generated from the protocol schema, so if
  that draft is agreed, the new `boundMs` shape is covered by it with no hand-written check.
- **With the runner's timeout.** `timingEnvelope` (`packages/feat-emit-ts/src/index.ts`) adds the eventual window to
  the per-test timeout but neither `forMs` nor this bound. It gains `settleAfterHeal` so a declared bound cannot be cut
  short by the test runner.

## Already promised (not reopened)

- EXT-19 as re-anchored (founder 2026-12-29, flmnt 8d0d7813, Q1 "(a) Harness heals (Recommended)"): `for` counts from
  the trigger's answer; the harness heals by `heal(arm)` and the protocol's `heal` request. This draft adds a step
  after the heal and changes nothing before it.
- EXT-19 re-anchor Q2 (a): a product that retries after its answer is the case `for` now specifies (corpus exemplar
  #15: "the event lands after the heal (eventual; awaitConvergence settles it)"). That sentence assumed the store's
  settle would see the late write; it cannot when the write is scheduled inside the system. This draft is the missing
  half of that promise.
- ADR-0021 (flmnt 9bb31925): a store's `settle()` vouches only for effects already written. Not changed.

## Already answered by this repository's rulings

- ADR-0041 and EXT-19 Q3: the harness's timers run on the injected `Clock`; the settle bound joins the heal timer
  there, so SPEC-RT-018's scenarios never race wall time.
- Fault shape C (founder 2026-11-13): an optional field or request keeps the protocol at version 2.
- ADR-0036: the response role is named `response` on the wire (`deliver … to response`); the settle reuses that name.
- Owner ruling 15: decide by events, with a fixed bound only for an absence. The bound here is a ceiling on an event
  (the host's answer), never a sleep.

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| **The stdio service adapter forwards each store's settle to the host.** | At the integration tier the stores are the Neo4j and Redis adapters, not the stdio service role, so there is nothing to forward from; a store adapter would have to know the response host exists, coupling two adapters that share nothing. It also only runs for services declared `eventual`: graph and cache are `strong`, so `awaitConvergence` returns before any settle is asked. And it would change ADR-0021's meaning of a store settle ("visible") into "the system is idle", for every store, in every case. |
| **A per-scenario "after heal, eventually" annotation in the spec.** | A language change (grammar reference, corpus exemplar, parser and IR, full corpus re-validation) for a fact about the system, not about the scenario: every timed-fault scenario of a system that retries would need it, and forgetting it is the same silent miss. It still needs a mechanism to know when to stop waiting, which reduces to either this settle or a ceiling. |
| **A fixed post-heal delay (a configured `afterHealMs` the harness sleeps).** | A bare sleep. Too short on a slow runner (the EXT-19 defect class: the duration written is not the duration the product gets) and pure waste on a fast one; a delay that is long enough for a 4 s backoff slows every timed-fault case by 4 s. The bound in this draft is a ceiling on an answer: a host that settles in 10 ms ends the wait in 10 ms. |
| **Declare graph and cache `eventual` and rely on the convergence wait.** | Mis-declares the stores, changes every other scenario's ordering default (ADR-0024: eventual is a multiset), and still exits at once, because both adapters offer `settle()` and the fence vouches immediately (above). Absence predictions would then sit the full ceiling. |
| **Teach the Neo4j and Redis adapters to see the system's retries.** | A store cannot see a timer inside another process. |
| **Settle the response on every case, not only after a heal.** | Larger than the gap: it would change the timing of every case of every consumer and widen ADR-0021's stated boundary in general. PS-Q1 keeps it to the heal. |
| **A new protocol method (for example `drain`) instead of `settle` with `service: "response"`.** | A second name for the same question ("has everything settled?"), and a second closed shape. Reusing `settle` with the response role's existing wire name follows ADR-0036. PS-Q4 asks. |

## Open, with recommendations (one table, for a bulk reply)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| PS-Q1 | When does the harness ask the system to settle? | (a) Only in a case that heals a timed fault, after the last heal. (b) After every trigger, in every case, once declared. (b) also covers a system that queues work after any answer, but changes the timing of every case and reaches well past the reported gap. | (a). It is the gap that was found, and (b) can follow on its own request. |
| PS-Q2 | Where does the time limit for that wait come from? | (a) A number the config states per tier, `response.settleAfterHeal`, required whenever the wait is wanted, with no default. (b) Reuse the stores' `convergenceTimeout`: no new key, but strong stores have none, and the two waits mean different things. (c) A built-in default (say 10 s): nothing to write, but a silent number. | (a). The person who knows the system's backoff states it once per tier; a unit-tier config can say `false`. |
| PS-Q3 | What happens when a config says nothing at all about it? | (a) `feat lint` reports it as an error, SETTLE_UNDECLARED, for each scenario that heals a timed fault; the fix is one line in the config, either a time limit or `false`. (b) A lint warning only: nothing breaks, but a warning is easy to miss, which is how this gap stayed hidden. (c) The harness refuses such a case when it runs: also catches it, but only after a CI run, and it would fail every existing timed-fault spec at once. | (a). One config line per tier, caught before anything runs. SPEC-ANL-002's lint probe writes `false` so its own scenarios are unaffected. |
| PS-Q4 | How is the wait asked over the stdio protocol? | (a) The existing `settle` request with `service: "response"` and a new optional `boundMs`, the response role named as `deliver … to response` names it. (b) A new request, for example `drain { boundMs }`: clearer at a glance, but a second request that asks the same question. | (a). One fewer request for every host to learn, and the protocol stays at version 2 either way. |
| PS-Q5 | Release. | Changed: `@mmmnt/feat-types` (the response adapter's optional `settle(boundMs)`, the config key), `@mmmnt/feat-runtime` (the step, preflight, config validation), `@mmmnt/feat-adapter-stdio-jsonrpc` (the response role's settle, the schema copy), `@mmmnt/feat-analyze` (the lint rule), `@mmmnt/feature` (the lint wiring and the two schemas), `@mmmnt/feat-emit-ts` (the timing envelope). All additive; the lint error makes a config that heals timed faults add one line. | A minor bump through one changeset naming those six packages (the fixed group moves every package together). No grammar, parser or IR change. |

## What changes on agreement (under the recommendations)

| Where | Change |
|---|---|
| `packages/feat-runtime/harness-post-heal-settle.feat` + `.contract.json` | This folder's SPEC-RT-018 goes home at `status agreed`. |
| `packages/feat-runtime/src/harness.ts` | Preflight: SETTLE_UNSUPPORTED. After the heal block (`:520-531`) and before `awaitConvergence` (`:533`): the settle, raced on the injected clock; SETTLE_TIMEOUT / SETTLE_UNSUPPORTED violations. |
| `packages/feat-runtime/src/load-config.ts` | Validates `response.settleAfterHeal` (integer >= 1 or false). |
| `packages/feat-runtime/fixtures/harness/stub.mjs`, six `fault-settle*.config.json` | The response stub's `invoke.settle` modes and the fixtures named in SPEC-RT-018's header. |
| `packages/feat-types/src/index.ts` | `ResponseConfig.settleAfterHeal?: number \| false`; `FeatResponseAdapter.settle?(boundMs): Promise<boolean>`. |
| `schemas/feat.config.schema.json`, `schemas/feat-host-protocol.schema.json`, `adapters/stdio-jsonrpc/schemas/feat-host-protocol.schema.json` | `schemas.change.patch` here (validated with Ajv: `{service:"log"}` and `{service:"response",boundMs:5000}` pass; `{service:"log",boundMs:5000}` and `boundMs:0` are refused). |
| `adapters/stdio-jsonrpc/transport.feat` + `.contract.json` | This folder's copy goes home at `status agreed`: amendment header, two enforce lines, `SettleInput` / `SettleResult` / `SettleError`, six scenarios. Every other line is byte-identical to main. |
| `adapters/stdio-jsonrpc/src/adapters.ts`, `fixtures/fake-host.mjs`, `fixtures/settle-response.mjs` (new) | `StdioResponseAdapter.settle(boundMs)` with a request timeout of at least the bound; -32601 becomes SETTLE_UNSUPPORTED naming the host command. The fake host's canned response-role settle and the `no-response-settle` mode. |
| `packages/feat-analyze/lint-settle-after-heal.feat` + `.contract.json`, `src/index.ts` | SPEC-ANL-003 goes home; `lintSettleAfterHeal(spec, config)`. |
| `packages/feature/src/commands/lint.ts`, `packages/feature/fixtures/lint-probe.mjs` | The rule runs with the config `feat lint -c` reads; the probe's `lintSettleLines`, and `"settleAfterHeal": false` in the config LintFaultLines writes (one sentence of SPEC-ANL-002's header). |
| `feat.config.json` | `feat.config.change.patch` here: the probe commands `SettleResponse` and `LintSettleLines`. |
| `packages/feat-emit-ts/src/index.ts` | `timingEnvelope` adds `response.settleAfterHeal`. |
| `docs/adr/ADR-0023-adapter-interface-v2.md`, `docs/adr/README.md` | A dated amendment "After a heal, the system settles": the decision, the rejected alternatives above, the boundary it closes in ADR-0021. |
| `docs/grammar-reference.md` | The `fault` row's timed sentence gains: "with `response.settleAfterHeal` declared, the harness then waits for the system to settle". No syntax change. |
| `adapters/stdio-jsonrpc/README.md` | The response-role settle, for host authors. |
| `.changeset/` | Minor for the six packages of PS-Q5. |

## FEATURES.md row (FEATURES.md is a local working file, so the row is staged here)

| **EXT-19b Post-heal settle, `response.settleAfterHeal`** | After a timed fault heals, the harness asks the response adapter (a stdio host: `settle { service: "response", boundMs }`) to settle the system's in-flight and scheduled work within a declared bound before any capture closes; SETTLE_TIMEOUT / SETTLE_UNSUPPORTED fail the case; lint SETTLE_UNDECLARED when a config says nothing. Reported by a consumer whose system retries on its own backoff after answering | EXT-19 re-anchor 8d0d7813; ADR-0021 9bb31925 | post-M6 | SPEC-RT-018, SPEC-ANL-003, SPEC-RPC-001 (amendment), all draft, drafts/post-heal-settle | spec'd (draft) |

## Verification state

- Built this worktree (`pnpm install --frozen-lockfile`, `pnpm build`) and ran the CLI on a scratch config pointed at
  this folder with `feat.config.change.patch` applied: `feat lint` 0 errors (the draft-status notices, and the
  NESTED_SCHEMA_OPEN warnings SPEC-RPC-001 already carries on main); `feat audit` 0 errors; `feat generate` compiles all
  three suites. The generated files and the scratch config were deleted. No implementation exists; no suite was run.
- `schemas.change.patch` applies cleanly to main (`git apply --check`), and both patched schemas compile under Ajv.
