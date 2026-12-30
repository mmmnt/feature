# A fault written before a given execute is armed before it: faults in written order (draft)

**Flip request.** Agree the SPEC-RT-003 amendment (`packages/feat-runtime/harness-faults.feat`), the SPEC-RT-009
amendment (`packages/feat-runtime/harness-given-order.feat`) and the SPEC-CORE-001 amendment
(`packages/feat-core/parse.feat`) with the new corpus exemplar #23 (`corpus/given-fault-order/`), all in this folder at
`status draft`, answering FG-Q1 to FG-Q6 as recommended below? Status: **draft**, awaiting the founder.

## The gap (verified against this repository at 6f02c2e)

A consumer's spec (flmnt FLMNT-SPEC-SRV-005, `subgraph_held_deliveries.feat`, agreed by flmnt decision 9dfa6114) needs
the precondition "a delivery is held because the cache did not answer". Its given reads, in this order:

```
seed ...                                         (the run's start is history)
fault cache Connection Partition until reset
execute RehandDelivery { ... }                   (must fail its five attempts under the fault and end held)
```

then a `when` that lists the held deliveries, or releases one. The report: the harness arms a case's faults only after
its seeds and given executes, so the execute never meets the fault and the delivery is never held.

What the source says (the reported `dist/harness.js` near line 382 is the compiled form of these lines; `dist/` is not
in the repository):

| Step | Where | When |
|---|---|---|
| Preflight (every refusal: malformed order, FAULT_UNSUPPORTED, FAULT_OVERLAP, ...) | `packages/feat-runtime/src/harness.ts:313-361`, called at `:405` | before any adapter call |
| Resets, clock, random seed | `harness.ts:421-433` | |
| Seeds and given executes, in written order (`given.order`, ADR-0025) | `harness.ts:436-464` (the loop at `:449`) | |
| **Faults armed**, in their own written order, untimed and timed alike | `harness.ts:466-475` (`adapter.fault!(arm)` at `:474`) | **after every seed and given execute** |
| `startCapture` on every service | `harness.ts:483` | after the arm |
| Trigger: the `when` invoke, or the deliveries | `harness.ts:492`, `:498-518` | |
| Timed faults (`for`, 0.21) healed `forMs` after the trigger answered | `harness.ts:520-531` | after the trigger |
| `awaitConvergence`, `stopCapture` | `harness.ts:533`, `:536` | |
| FAULT_NOT_CONSUMED from `firedFaults()` | `harness.ts:538-556` | after `stopCapture` |

- The order is the same at the unit tier and the integration tier: a tier only selects the config (ADR-0024); `runCase`
  is one code path, and an untimed fault and a timed fault are armed in the same loop.
- The IR cannot say anything else. The parser records a fault line in `given.faults` (`packages/feat-core/src/parse.ts:1089-1094`)
  and never in the written order: `recordGivenStep` (`parse.ts:393-400`) notes only `"seed"` and `"execute"`. A fault
  written inside the given, before the execute, therefore arms late exactly as one written after it. There is no other
  way to arm a fault early today.
- This is ruled ground, not an accident. ADR-0023 D3 (founder 2026-11-09): "The harness arms after seeds and executes,
  before the capture window, in written order". ADR-0025 decision 1 (founder ruling cd1ed65b): "Faults are still armed
  after every given step and before the capture window (ADR-0023)". The harness comment gives the reason: "setup never
  consumes them". Both are amended by this draft, which keeps that reason for every fault written after the given's
  steps.
- The claim is reproduced, not only read: this folder's six new SPEC-RT-003 scenarios, generated and run against main's
  harness, fail (a fault named in the order is refused as a malformed order today); the 30 scenarios SPEC-RT-003 already
  had and SPEC-RT-009's six pass unchanged against main.

The report is confirmed.

## Domain delta

- **Write** (the spec author, no new syntax): a `fault` line's place among the given's `seed` and `execute` lines is
  where it is armed. `fault ...` then `execute X` arms before X; `execute X` then `fault ...` arms after X, as today.
- **Record** (parser, SPEC-CORE-001): in a given where some fault line is written before a seed or an execute line,
  `given.order` names every seed, execute **and fault** line in written order, the n-th `"fault"` naming
  `given.faults[n]`; the order is then written even if the given has only one of seeds and executes. Any other given's
  IR is unchanged: no `"fault"` in its order (FG-Q2).
- **Arm** (harness, SPEC-RT-009 walks the order, SPEC-RT-003 arms): a `"fault"` step arms the next fault with the same
  `fault(arm)` as today. Faults the order does not name are armed after the walk, as today. Every fault is still armed
  before `startCapture`.
- **Hold** (SPEC-RT-003): a fault armed in the given keeps its count through the trigger: once, times n and until reset
  are consumed by calls from the arm on, whether a given execute or the trigger makes them; a timed fault is held with
  no deadline and healed `forMs` after the trigger answered, as now (FG-Q3).
- **Count** (SPEC-RT-003): `firedFaults()` counts from the arm, so a firing during a given execute counts toward the
  fault's count; FAULT_NOT_CONSUMED is decided after `stopCapture`, as now (FG-Q4).
- **Refuse**, each before any adapter call, so before any seed or execute has run:
  - an order whose count of `"fault"` is neither 0 nor `given.faults.length` (a malformed IR): Error naming the anchor,
    CASE_THREW at the probe (SPEC-RT-009);
  - a fault the binding cannot produce, wherever it is written: FAULT_UNSUPPORTED (SPEC-RT-003, unchanged code and
    moment, now pinned for a fault written before the first given step);
  - FAULT_OVERLAP and FAULT_REQUIRES_SERIAL: unchanged.
- **Unchanged**: capture (the window still opens after the last given step, so effects of an execute that ran under a
  fault are never captured or predicted), the timed fault's anchor and heal, `settleAfterHeal` (drafts/post-heal-settle),
  every adapter, the Host Protocol, the grammar's syntax, the language version (`feat 1.0`), lint and audit.

## How it composes

- **With the timed fault (EXT-19, re-anchored, flmnt 8d0d7813).** A timed fault armed before a given execute is held
  through that execute and through the trigger, and healed `forMs` after the trigger answered. Arming it earlier moves
  nothing about its heal; the capture window waits for the heal exactly as now. Scenario: "a timed fault armed before a
  given execute holds through it and heals its duration after the trigger answered".
- **With drafts/post-heal-settle (SPEC-RT-018, draft).** That settle runs after every heal has answered; heals are
  unchanged, so the settle sees the same sequence. No interaction, and either draft can be agreed alone.
- **With `given.order` (ADR-0025).** The same array, one more kind. A given that writes a seed before a fault gets the
  fault armed after that seed; ADR-0023 D3 already says an adapter's own `seed()` is never faulted, so a fault written
  before a seed changes nothing about the seed (FG-Q5).
- **With FAULT_NOT_CONSUMED.** Every adapter that implements `firedFaults()` today counts from the arm to the next
  `reset()` (the harness stub does: `fixtures/harness/stub.mjs:77-110`); the Neo4j, Redis, Kurrent and stdio adapters
  implement none and stay exempt. A `once` fault written before an execute and consumed by it is consumed; the trigger
  then runs unfaulted, which is what the spec says.
- **With the stdio host (unit tier).** The host receives the same `fault` request, only earlier: before the given
  execute's `invoke` instead of before the trigger's. The README already says the host applies a fault "to the next
  `times` calls (or to every call until the next `reset`)", with no exception for a given execute, and that the host's
  own `seed` and capture are never faulted. No new request, no new field: **protocol version stays 2, no bump**. A
  request is never queued behind a blocked call: the fault request is answered before the execute's invoke is sent.
- **With the integration tier.** A transport fault (`Connection ...`) is armed through the product adapter's proxy, the
  same call earlier. The consumer's line `fault cache Connection Partition until reset` is offered by the Redis adapter
  with `options.proxy` (EXT-15, SPEC-ADPRDS-003, built in 64596eb, `until reset` only), so the integration tier needs no
  new fault form for this spec.
- **With the serial pass.** `feat run`'s sweep reads `given.faults` (unchanged), so an exclusive fault written before an
  execute still sends its file to the serial pass.
- **With derive.** `packages/feat-derive/src/index.ts:211-212` copies `given.order` verbatim into every case, an outline
  row's included; only its type widens.

## Backward compatibility, counted

- **This repository: 0 specs change meaning.** A sweep of every tracked `.feat`, fixture, probe and test file for a given
  in which a fault line is followed by a seed or execute line found none (the corpus exemplar `given-fault`, the
  `packages/feature/fixtures/fault/specs/ping.feat` fixture and every `fault` line in the grammar, analyzer and core
  tests either stand alone or follow the given's steps). Every existing exemplar's IR stays byte-identical, because the
  parser writes `"fault"` into the order only when a fault precedes a step.
- **Harness probes that build IR by hand** (SPEC-RT-003, SPEC-RT-009 and others) carry no `"fault"` in any order, so
  each keeps its meaning: faults the order does not name arm last. All 34 existing scenarios of the two specs pass
  against main as written.
- **Suites generated before the change** carry no `"fault"` in their order, so they run as before until regenerated
  (ADR-0025 decision 3, same mechanism).
- **Consumers.** Any consumer spec that writes a fault line before a seed or execute line changes meaning when it
  regenerates: today that position is ignored. It is not silent in the common case: such a spec usually *wants* the
  new meaning (flmnt's SRV-005 is written that way and fails today), and one that relied on the fault arming late will
  see its given execute meet the fault, so its prediction or FAULT_NOT_CONSUMED count moves and the case fails loudly;
  `feat verify` also reports drift for the regenerated suite, exactly as ADR-0025's change did. The residual risk is a
  spec whose given execute's failure under the fault goes unnoticed and whose prediction still holds; the release note
  names the one-line fix (move the fault line below the execute). FG-Q1 and FG-Q2 weigh this.

## Already promised (not reopened)

- ADR-0023 D3 (founder 2026-11-09, rulings 05537e6e (3) and 0026e0ea): `fault` is a given line, a precondition, never an
  assertion; armed before the capture window; disarmed by `reset()`; FAULT_UNSUPPORTED before any effect. All kept;
  only "after seeds and executes" becomes "at its written place, which is after them unless written before them".
- ADR-0025 (founder ruling cd1ed65b, "Feature: written order (Recommended)"): a given is history in the order written;
  `given.order` is written only when it adds information; an IR without it means what it meant. This draft applies the
  same rule to the one given line it left out.
- EXT-19 as re-anchored (founder 2026-12-29, flmnt 8d0d7813): `for` counts from the trigger's answer, the harness heals.
  Unchanged.
- INV-9: nothing before the capture window is a captured effect. Kept: every fault, wherever written, is armed before
  `startCapture`.

## Already answered by this repository's rulings

- Fault shape C (founder 2026-11-13): an optional field or request keeps the protocol at version 2. This draft adds
  neither; the version question does not arise.
- ADR-0025 consequence 1: a regenerated spec whose given now runs as written "changes meaning ... This is the fix, and it
  is not additive". The precedent for FG-Q2.
- ADR-0023, "D3: `feat 1.1` for the new line" rejected: a version bump for a change no file in the repository relies on.
  Same here: `feat 1.0` stays.
- The fixed version group (every package moves together, all 0.x): a minor bump, as the re-anchor (Q5) and EXT-19 took.

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| **An explicit marker**, e.g. `fault now cache ...`, `fault cache ... before next`, or a separator line `arm faults` among the given's steps. | Nothing silently changes, but the line's position already reads as history (ADR-0025), so a marker makes a fault the one given line whose position means nothing unless decorated; the consumer must edit its agreed spec text; and it is a grammar change (reference, corpus, parser, IR, full re-validation) for 0 affected specs here. FG-Q1 asks. |
| **A `given:` sub-block for faults with its own position** (`faults:` before `when:`). | A grammar change that moves faults out of the line order instead of into it. |
| **Scope a fault armed in the given to the given** (disarm it before `startCapture`). | Only `reset()` disarms an untimed fault, and `reset()` empties the store, so the precondition the given built would be destroyed; it would need `heal()` on every adapter for every count. And flmnt's release scenario needs the fault to hold through the trigger ("held again while the cache still does not answer"). FG-Q3 asks. |
| **Count only firings inside the capture window for FAULT_NOT_CONSUMED.** | A new adapter call to mark the window's start on every fault-capable adapter, and a fault whose only job is to fail the given execute (`once` before it) would always be "not consumed". FG-Q4 asks. |
| **Always write `"fault"` into `given.order`** (every given that has faults and steps). | Pure written order, but every existing given with a trailing fault would get a new IR, a drift report in every consumer's `feat verify`, for no change in meaning. |
| **Let a timed fault armed before a given execute count `for` from that execute's answer.** | A second anchor for one count word; the re-anchor ruling rejected two anchors (Q2 (b)). FG-Q3 keeps one. |
| **A config flag that turns the new order on.** | A config key that changes what a spec means (CLAUDE.md: no ungoverned mechanisms). |
| **The consumer works around it** (seed the held state directly instead of producing it under a fault). | Possible only if the held state is a store fact; flmnt's held delivery lives in the workflow port's memory, which no seed reaches. And it would leave Feature unable to say "this happened because the store was down". |

## Open, with recommendations (one table, for a bulk reply)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| FG-Q1 | How does a spec say "arm this fault before that given step"? | (a) By where the line is written, nothing else: a fault line above an execute is armed before it. The consumer's agreed spec needs no edit; no syntax change. A fault line already written above an execute in some consumer's spec changes meaning when it regenerates. (b) An explicit marker on the line (for example `fault now ...`): nothing existing changes meaning, but the consumer must edit its agreed spec, the grammar grows, and a fault becomes the only given line whose position means nothing unmarked. | (a). It is how seeds and executes already read (ADR-0025), and no spec in this repository changes meaning. |
| FG-Q2 | What happens to existing specs that already write a fault above a seed or an execute? | (a) They take the new meaning on regeneration, with `feat verify` reporting drift and a release note giving the one-line fix (move the fault below), as ADR-0025 did. (b) The same, plus a lint warning on every fault written above a step for one release: catches a silent change, but fires on every spec that uses the feature on purpose, the consumer's included. (c) Keep the old meaning unless a marker is present: that is FG-Q1 (b). | (a). Zero affected specs here, and a spec that depended on the old order usually fails loudly once its execute meets the fault. |
| FG-Q3 | Once armed in the given, how long does the fault last? | (a) As its count says, through the trigger: `until reset` the whole case, `once`/`times n` until used, a timed fault healed its duration after the trigger answered, as now. (b) Only during the given, disarmed before the trigger: would need a heal on every adapter for every count (only `reset()` disarms today, and it empties the store), and the consumer's release scenario needs the fault still on. | (a). Nothing about a count's meaning changes; only the moment it starts. |
| FG-Q4 | Does a fault that fires during a given execute count as consumed? | (a) Yes: consumption counts from the arm, as every adapter that reports it already does. (b) Only firings inside the capture window count: needs a new adapter call, and a fault meant to fail only the given execute would always be reported "not consumed". | (a). |
| FG-Q5 | A fault written above a `seed` line (and below nothing else)? | (a) Armed there too: one rule for every given line; a seed is never faulted (ADR-0023 D3), so it has no effect on the seed, and the IR records it. (b) A lint warning that the position has no effect. (c) A parse refusal. | (a). Simplest rule; (b) can follow if anyone finds it confusing. |
| FG-Q6 | Release. | Changed: `@mmmnt/feat-core` (the parser records fault positions), `@mmmnt/feat-types` (`GivenStep` gains `"fault"`), `@mmmnt/feat-runtime` (the walk arms faults, the preflight check widens), `@mmmnt/feature` (the IR schema). `@mmmnt/feat-derive` only by the widened type. No adapter, no protocol, no lint, no grammar syntax. | A minor bump through one changeset naming those packages (the fixed group moves every package together). Consumers change nothing in their spec text. |

## What a consumer must change

Nothing in its spec text. flmnt's SRV-005 scenarios, as agreed, mean what they say once flmnt takes the minor bump
and regenerates: the fault is armed after the seed and before `RehandDelivery`, holds through the trigger, and the
cache firing during the given counts as consumed. Two notes for that consumer, outside this draft: the given execute
waits out five attempts with backoff, and the generated test's timeout (`timingEnvelope`) does not budget for a slow
given execute; and at the integration tier the Redis adapter needs `options.proxy` for its Connection faults.

## What changes on agreement (under the recommendations): implementation touch points

| Where | Change |
|---|---|
| `packages/feat-runtime/harness-faults.feat`, `harness-given-order.feat` | This folder's copies go home at `status agreed` (their contracts are byte-identical to main and stay). |
| `packages/feat-core/parse.feat` | This folder's copy goes home at `status agreed` (contract unchanged). |
| `corpus/given-fault-order/` (new, 4 files), `corpus/README.md` | This folder's exemplar #23 goes home; the README's table gains row 23. The `.ir.json` here was produced by main's parser and then given the three `order` arrays by hand; the build regenerates it and must get the same. |
| `packages/feat-core/src/parse.ts` | `recordGivenStep` (`:393-400`) also notes `"fault"` from the fault branch (`:1089-1094`); `given.order` is written when both seeds and executes exist (as now, without `"fault"` entries) or when a fault was noted before any seed or execute (then with every kind). |
| `packages/feat-types/src/index.ts` | `GivenStep = "seed" \| "execute" \| "fault"`; the `Given.order` doc comment. |
| `packages/feat-runtime/src/harness.ts` | `HarnessCase.given.order` type (`:139`); preflight (`:314-323`): admit `"fault"`, count 0 or `faults.length`; the walk (`:440-464`): a `"fault"` step arms the next fault (the body of `:471-475`, timed faults still pushed to `timed`); the arm loop (`:466-475`) arms only the faults the walk did not. |
| `schemas/builtspec.schema.json` | `schemas.change.patch` here (validated with Ajv: every corpus IR and this exemplar's pass; an order holding another value is refused). |
| `docs/adr/ADR-0023-adapter-interface-v2.md`, `docs/adr/ADR-0025-given-written-order.md`, `docs/adr/README.md` | A dated amendment "Faults in written order" in ADR-0023 (the decision, the rejected alternatives above) and a pointer from ADR-0025 decision 1. |
| `docs/grammar-reference.md` | The `fault` row (`:266`) and the paragraph at `:283`: "armed at its written place among the given's seeds and executes (after them when written after them) and before the capture window". No syntax change. |
| `corpus/given-fault/given-fault.feat` | Header comment only ("armed after the seeds and the given executes have run" gains "unless written before them"); its scenarios and IR are unchanged. |
| `adapters/stdio-jsonrpc/README.md` | One sentence for host authors: a fault may arrive before a given execute's `invoke` and applies to it. |
| `.changeset/` | Minor for the packages of FG-Q6. |

## FEATURES.md row (FEATURES.md is a local working file, so the row is staged here)

| **EXT-21 Faults in written order** (the next free EXT number at 6f02c2e; renumber if another lane took it) | A `fault` line written before a given `seed` or `execute` is armed at that place, so a given execute can run under the fault (a delivery held because the store was down); the parser records fault positions in `given.order` only when a fault precedes a step, so no existing IR changes; the fault then holds through the trigger as its count says. Reported by a consumer whose held-delivery spec could not reach its precondition | ADR-0023 D3, ADR-0025 cd1ed65b, EXT-19 re-anchor 8d0d7813 | post-M6 | SPEC-RT-003, SPEC-RT-009, SPEC-CORE-001 (amendments), all draft, drafts/fault-before-given | spec'd (draft) |

## Verification state

- Built this worktree (`pnpm install --frozen-lockfile`, `pnpm build`) and ran the CLI on a scratch config pointed at
  this folder, with `schemas.change.patch` applied and main's corpus and parser fixtures copied beside the draft so the
  golden paths resolve: `feat lint` 3 specs, 0 errors, 0 warnings (the three draft-status notices); `feat audit` 3 specs,
  0 with errors (warnings: draft status, no generated file); `feat generate` compiles all three suites.
- Ran the two generated harness suites against main's (unchanged) harness: 36 passed, 6 failed. The 6 failures are
  exactly the new SPEC-RT-003 scenarios, i.e. the gap; every scenario that existed before passes, and so do SPEC-RT-009's
  two new scenarios (they pin behaviour main already has and must keep).
- The scratch config, the copies and the generated files were deleted. No implementation exists.
- `schemas.change.patch` applies cleanly to main (`git apply --check`); under the patched schema all 22 corpus IRs and
  the new exemplar's validate.
