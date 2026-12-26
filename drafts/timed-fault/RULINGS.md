# EXT-19 timed faults: rulings workshop (draft)

Requested by flmnt as EXT-19 (flmnt issue #560), for its rank 217 write scenario
(`fault graph Connection Partition for 1500ms`). Status: AGREED by the founder 2026-12-20, verbatim "agreed": Q1 to Q8 as recommended below, Q2 INVALID_REQUEST (relayed
by the flmnt coordinator; the flmnt memory was unreachable, so no decision id is cited). Build part 1 (SPEC-CORE-001,
exemplar #15, SPEC-RT-003, SPEC-ANL-002, SPEC-RPC-001, SPEC-GRM-001) runs natively and moves each spec home as it is
built; part 2 (SPEC-FPX-001, SPEC-ADPNEO-002, SPEC-ADPKUR-002) stays here, agreed, until a container slot (Q8).

Drafts in this folder:

| File | What it is |
|---|---|
| `ADR-0023-AMENDMENT-DRAFT.md` | the "Timed faults" amendment item and its rejected alternatives |
| `grammar-reference.change.md` | the `fault` row and the paragraph after it |
| `schemas.change.md` | the IR schema, the Host Protocol schema, the contract deltas |
| `corpus/given-fault/given-fault.feat` | exemplar #15 gains a timed-fault scenario |
| `packages/feat-core/parse.feat` + `fixtures/` | SPEC-CORE-001 amended: the `for` count, 4 accepted and 7 refused fixtures (SPEC-OK-204 to -207, SPEC-BAD-167 to -173), the hint's form |
| `packages/feat-runtime/harness-faults.feat` + contract | SPEC-RT-003 amended: preflight (`for`, FAULT_OVERLAP), arm with forMs, the window waits for the heal, consumption |
| `packages/feat-analyze/lint-fault-overlap.feat` + contract | SPEC-ANL-002, new: the lint half of FAULT_OVERLAP |
| `adapters/stdio-jsonrpc/transport.feat` + contract | SPEC-RPC-001 amended: protocol `forMs`, the arm mapping, the refusals |
| `adapters/fault-proxy/fault-proxy.feat` | SPEC-FPX-001 amended: `arm(fault, detail, { forMs })` heals by its own disarm |
| `adapters/neo4j/transport.feat`, `adapters/kurrent/transport.feat` | SPEC-ADPNEO-002, SPEC-ADPKUR-002 amended: Connection faults declare `for` |
| `feat.config.change.patch` | the probe command `LintFaults` for SPEC-ANL-002 |

## Already promised (not reopened)

- flmnt FD-3 (a), decision 0756b6f6: the form `fault <service> Connection Partition for <duration>`, under an EXT row
  with a release and a pin, honoured by the unit-tier spec host as a timer.
- flmnt TF-1 to TF-8, agreed by the founder 2026-12-19, verbatim "agreed": TF-1 the arm carries `forMs` and the fault's
  owner heals it, not a harness timer; TF-2 the capture stays open until every timed fault has healed; TF-3 wall-clock
  time; TF-4 `for <n>ms|s`, n ≥ 1, anything else MALFORMED_SYNTAX; TF-5 FAULT_OVERLAP for a timed fault beside another
  fault on the same service and operation, FAULT_UNSUPPORTED for a service that cannot time a fault; TF-6 the row is
  EXT-19; TF-7 and TF-8 are flmnt's own (its spec host, its integration gap).

## Already answered by this repository's rulings

- c7af7871: catalogs declare counts and an undeclared count is FAULT_UNSUPPORTED. `for` is one more count word, and
  the array shape never declares it (as ADR-0042's draft rules for `after`).
- Fault shape C (founder 2026-11-13, "Fix in Feature (Recommended)"): an optional field on the `fault` request keeps
  the protocol at version 2.
- Owner ruling 15 (2026-11-25): a probe decides by events, with a fixed bound only for an absence. The drafts follow
  it: `healed:<ns>` waits for the library's heal, and `wait:<ms>` appears only where a cancelled heal must not fire.
- ADR-0041: timers a scenario depends on run on an injected `Clock`. Q3 applies it to the harness's window wait.

## Open, with recommendations (one table, for a bulk reply)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| Q1 | Flip this folder to agreed as drafted? The flmnt agreement ruled the behaviour; this repository's lifecycle (draft → agreed by the founder) still governs its specs and ADR. | Flipping as drafted lets the build start. A different reading of any TF item changes the matching lines. | Flip, with the answers below folded in. |
| Q2 | The code for a protocol `fault` request carrying `forMs` with `times` or `untilReset`, or `forMs` < 1. flmnt's README names PROTOCOL_VIOLATION "as for times with untilReset today", but today that request is INVALID_REQUEST (SPEC-RPC-001, "a fault with both a count and until reset never reaches a host"). | INVALID_REQUEST keeps one code for every request the schema refuses before a host is spawned. PROTOCOL_VIOLATION is this spec's code for a bad answer from a host. | INVALID_REQUEST, as drafted. The README's intent ("as today") holds; only its code name was wrong. |
| Q3 | The clock of the harness's window wait (TF-2). | (a) The harness takes an injected `Clock`, the real one by default, and SPEC-RT-003's probe advances a manual clock on the stub's events: the scenarios never race wall time (ADR-0041's pattern). (b) Real time with margins in the scenarios (1500 ms held, 2000 ms waited): each scenario costs ~2 s and can flake under host load (issue #4's history). | (a). The default stays wall time, so TF-3 holds in every real run. |
| Q4 | Where FAULT_OVERLAP's lint finding points. The IR carries no line numbers. | (a) Name the faults by their position in the given and their text (drafted). (b) Raise it in the parser, with lines, as ADR-0040 does for a second `clock at`; but then it is a parse error, not the lint TF-5 (a) names. | (a). |
| Q5 | Which Connection faults declare `for` in the Neo4j and Kurrent adapters. | All three (Timeout, ConnectionReset, Partition) share the same heal (the library's disarm). Partition only is the one consumer's need. Kafka, DynamoDB, KMS and Redis stay `reset` only until asked. | All three in Neo4j and Kurrent, as drafted; the others unchanged. |
| Q6 | Does SPEC-GRM-001's TextMate amendment (scoping `for <n>ms` / `for <n>s`) ride with this build? | The precedent (c457e30, ADR-0030) carries it with the language change; leaving it out ships an unscoped keyword. | Yes; it is drafted at build as c457e30 did. |
| Q7 | EXT-16 (`after <n>`, ADR-0042 draft, branch `l22/drafts` f32ab99, not agreed, not on main) amends the same SPEC-RT-003, SPEC-RPC-001 and SPEC-CORE-001. Does `after <n>` compose with `for`? | Composing means a skip, then a hold for a time: no consumer asks. Refusing keeps both forms small. Either way the second to land rebases its spec copies. | EXT-19 lands first, on its own. `after` with `for` is out of scope until a consumer asks; EXT-16's drafts rebase onto it. |
| Q8 | Build split. SPEC-FPX-001's, SPEC-ADPNEO-002's and SPEC-ADPKUR-002's scenarios need Toxiproxy, Neo4j and KurrentDB containers. | (a) Build 1, native: parse, corpus, harness, lint, stdio protocol (all flmnt's unit tier needs, TF-8), released first. Build 2: fault-proxy and the two adapters, in a container slot. (b) One build, held for the container slot. | (a). |

## Dropped from flmnt's request, with the reason

- SPEC-RT-003 "reset disarms a timed fault that has not healed": with TF-2 the window waits for the heal, so the
  harness never reaches a reset with a timed fault still held. Disarm on reset stays the adapter kit's obligation, as
  it is for every fault.
- The probe field `healedBeforeStop`: the stub's heal is written into the existing `calls` trace
  (`heal:<service>=<Operation>/<Fault>`), so RunResult gains no field and no existing prediction changes.

## Verification state

- Nothing is built. `feat lint` over this folder (built from main d9cf6ff, with `feat.config.change.patch` applied to a
  scratch config): 7 specs, 0 errors; the 71 warnings are NESTED_SCHEMA_OPEN on the same open contract blocks main
  already reports. The new scenarios are not run: they are red by construction until the build.
- The corpus exemplar's new line is MALFORMED_SYNTAX on main, which is the change itself.
- Every amended spec carries `status draft` and its amendment header; every unamended scenario is byte-identical to
  main d9cf6ff, except the six SPEC-CORE-001 refusal rows whose hint's form gains `for`, and the six SPEC-RPC-001
  ArmResult predictions that now state `hostSawForMs: absent` (ADR-0038).

## SPEC-ANL-002 amendment (draft, 2026-12-24)

`feat audit` fails the agreed SPEC-ANL-002 on rule B2: its enforce line `rejects FAULT_OVERLAP` is predicted by no
scenario, because every scenario drives the rule (`LintFaults`, `response OK LintResult { level: "error" }`). Founder
ruling 2026-12-24, verbatim: "keep the rejection, fix the root cause, make sure we have a surace to assert in the
scenario". The draft `packages/feat-analyze/lint-fault-overlap.feat` (+ contract, `feat.config.change.patch`) keeps
the enforce block and the six agreed scenarios byte for byte and adds the surface the header already names: the
`feat lint` command, which exits 1 on an error finding. A new probe `LintFaultLines` runs the CLI on a throwaway spec
(as SPEC-INIT-001's `InitProject` runs `feat init`) and answers `ERR LintRefusal { code, exit, errors, finding }`;
two `predict rejection FAULT_OVERLAP` scenarios and one clean pass go through it. ADR-0023's text ("at lint
(SPEC-ANL-002) and at preflight (SPEC-RT-003)") and the IR and Host Protocol schemas are unchanged. Checked with a
scratch config over the draft (main's config plus the patch): `feat lint` 0 errors, `feat audit` 0 errors (B2
clears; the live spec fails B2 today), `feat generate` compiles the suite. Status draft until the founder flips it.

Revision (2026-12-24). Asked whether the three agreed overlap scenarios stay on the rule probe (a) or move to the
command surface as refusals (b), the founder answered, verbatim: "b" (flmnt decision e8b83c39 follows up). The draft
now predicts every overlapping input as `predict rejection FAULT_OVERLAP` through `LintFaultLines`, with
`response ERR LintRefusal { code, exit: 1, errors, finding }` and `filesystem has []`: the three agreed scenarios keep
their titles and finding texts byte for byte, with their faults written as fault lines. The first of the two added
refusals duplicated "a timed fault after another fault on the same operation is an error naming both" and is merged
into it; the two-pair scenario (errors 2) and the clean pass stay. The three silence scenarios stay on `LintFaults`.
No contract schema became unused: LintResult serves the silence scenarios. Re-checked: `feat lint` 0 errors,
`feat audit` 0 errors (B2 clear).

Agreed (2026-12-24). Asked "Should I move SPEC-ANL-002 to agreed as revised?", the founder answered, verbatim:
"yes". The spec moves home to `packages/feat-analyze/lint-fault-overlap.feat` with `status agreed`, its contract
beside it, and the `LintFaultLines` route in `feat.config.json` (the patch is applied and removed).
