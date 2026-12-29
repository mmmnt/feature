# EXT-18: the Feat Host Protocol conformance suite (draft)

**Flip request.** Agree SPEC-KIT-001 (`packages/feat-adapter-kit/host-protocol.feat` in this folder) at `status agreed`,
answering HC-Q1 to HC-Q7 as recommended below? Feature then builds and releases the suite, and a product's CI runs it
against its own spec host over stdio. Status: **draft**, awaiting the founder.

## What is asked, and why

flmnt wants to run the suite in its `feat` job against `flmnt-feat-host` (FLMNT-SCAF-10). No released package ships it:
there is no package, test or spec for it. The ADR that rules it, `drafts/stdio-jsonrpc-adapter/ADR-DRAFT.md`, still
reads "Status: draft, awaiting the founder". Only its decisions are marked Ruled, and the ADR was never moved into
`docs/adr/`. So nothing here can be built until a spec is agreed.

## Domain delta

- Command: `checkHost({ command, cwd?, env?, profile })` spawns the host and runs every check against one host process.
  It answers `{ passed, failed, skipped }`, naming each check, with the detail of each failure.
  `hostProtocolContract(name, options)` registers one vitest test per check.
- Checks: the list in the spec's header. The envelope checks come first, then `<method>.valid` and `<method>.invalid`
  for every method of the schema (16 today, `heal`, `setSeed` and `transformSeed` among them), then the semantic checks
  of decision 10: additive setup, the namespace, peek and settle, setClock, fault consumption and disarm on reset, heal,
  and teardown.
- Refusals: PROFILE_INVALID (a profile key the suite does not know, or no services), HOST_UNAVAILABLE (the command
  cannot be started), both before any check runs. A host that breaks a rule is not a refusal: that check fails by name.
- Skips: a check that needs a profile entry the product did not give is skipped by name, never passed. The run fails
  when no check executed.

## Already promised (not reopened)

- Sift decision 05537e6e (founder 2026-11-09, "flip it"): "a Feature-owned protocol conformance suite run by Sift CI
  against sift-feat-host". The ADR draft's decision 10 lists what the suite covers: each method's valid and invalid
  requests, every closed result, the null-id parse-error answer, additive setup, `settle` and `peekCapture` semantics,
  `setClock` freeze and unfreeze, and `fault` consumption and its disarm on `reset`. Its Consequences add the namespace
  cases: setup with and without a namespace, a malformed namespace, the echo, a second role with another value, and
  `reset` leaving the namespace unchanged. The fake host of SPEC-RPC-001/002 tests the adapter, never a real host.
- EXT-19 as re-anchored (founder 2026-12-29, flmnt decision 8d0d7813-a3c7-5ff7-903a-d8807a14fc09): the protocol's
  optional `heal { service, kind }`. The suite checks it.

## Already answered by this repository's rulings

- ADR-DRAFT decision 4 and decision 11 (Ruled): the codes are -32700, -32600, -32601, -32602 and -32002, and a response
  to an unreadable line carries `id: null`. These are the codes the suite accepts.
- ADR-DRAFT decision 6 (Ruled): draft-07. The suite validates with Ajv's default class against the packaged schema.
- ADR-DRAFT decision 3: closed params and results. `<method>.invalid` sends an extra property, and `<method>.valid`
  validates the result against `#/definitions/results/<method>`.
- ADR-0041: the stdio host's request limit runs on an injected clock. The suite reuses that limit and adds no new
  timeout.
- Precedent for the home: `@mmmnt/feat-adapter-kit` is already "conformance suites for adapter authors" that are
  called from vitest.

## Open, with recommendations (one table, for a bulk reply)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| HC-Q1 | Spec'd or TCR? Lane L22's note of 2026-12-16 (`drafts/host-conformance` on its unpushed branch) planned TCR, after the kit's own precedent. | (a) Spec'd (SPEC-KIT-001): a probe runs the suite against a reference host and one mutant per check, and the generated suite proves that each broken rule fails its own check. This costs one founder flip. (b) TCR: hand-written tests and no flip, but nothing generated proves the suite fails a broken host. | (a). The suite is a gate. A gate that can pass a broken host is broken by construction, so its refusals belong in predictions. |
| HC-Q2 | Home and entry point. | (a) `@mmmnt/feat-adapter-kit`: `checkHost()` plus `hostProtocolContract()`, and a product adds one vitest file. The kit gains the packaged schema (from `@mmmnt/feat-adapter-stdio-jsonrpc`) and Ajv as dependencies. (b) A `feat host-check -- <command>` CLI in `@mmmnt/feature`: no vitest file, and a Rust CI calls one command. (c) A new package. | (a) now. (b) can wrap `checkHost()` later if a product asks for it. |
| HC-Q3 | What the schema leaves opaque. | The suite cannot invent a service name, an invoke command and its input, a seed record, a fault kind, or a way to read back the host's clock. (a) A product profile `{ services, invoke: { command, input }, seed?, fault?: { service, kind, invoke }, clock?: { invoke, path } }`, where a check that needs an absent entry is skipped by name. (b) Host-agnostic checks only, which drops fault, heal and setClock. | (a). It keeps every check that decision 10 names, and nothing is passed silently. |
| HC-Q4 | Optional methods (`setSeed`, `transformSeed`, `deliver`, `heal`). | A host may not serve them. (a) The profile lists the optional methods the host serves. A served method is checked fully, and a listed one answering -32601 fails. An unlisted one must answer -32601 or a valid result. (b) Every method is required. | (a). |
| HC-Q5 | How fault consumption is observed. | The protocol has no "fired" read. (a) Through the profile's `fault.invoke`: its response with the fault armed must differ from the unfaulted baseline, the first time only for `times: 1`, and until `reset` or `heal` for an until-reset arm. (b) Do not check consumption, which drops a ruled item of decision 10. | (a). |
| HC-Q6 | The reference host and the mutants the spec needs. | The fake host of SPEC-RPC-001/002 is not conformant: it crashes on a line that is not JSON and validates nothing. (a) A new fixture, `packages/feat-adapter-kit/fixtures/reference-host.mjs`, with `--break <check>` mutants. It is not shipped. (b) Extend `fake-host.mjs`, which mixes the two purposes the ADR keeps apart. | (a). |
| HC-Q7 | Release and the ADR. | (a) A changeset, kit minor (the fixed group moves every package), in the next release. The stdio ADR draft stays a draft, and its decision 10 gains a line pointing at SPEC-KIT-001. (b) First move the stdio ADR into `docs/adr/` as accepted, which is a separate flip. | (a). Accepting the ADR is worth its own ask, but it does not block this. |

## What changes on agreement

| Where | Change |
|---|---|
| `packages/feat-adapter-kit/host-protocol.feat` + contract | Moved home from this folder at `status agreed`. |
| `packages/feat-adapter-kit/src/host-protocol.ts`, `src/index.ts` | `checkHost`, `hostProtocolContract`. |
| `packages/feat-adapter-kit/fixtures/{probe,reference-host}.mjs` | The probe and the reference host with its mutants. |
| `feat.config.json` | The `CheckHost` route (`feat.config.change.patch` here). |
| `packages/feat-adapter-kit/README.md` | How a product runs the suite against its host. |
| `.changeset/` | `@mmmnt/feat-adapter-kit` minor. |

## FEATURES.md row (FEATURES.md is a local working file, so the row is staged here)

| **EXT-18 Host Protocol conformance suite** | `@mmmnt/feat-adapter-kit` `checkHost()` / `hostProtocolContract()`: the checks generated from `schemas/feat-host-protocol.schema.json` (every method's valid and invalid requests, closed results, null-id parse error, additive setup, namespace, peek/settle, setClock, fault consumption and disarm on reset, heal), run by a product's CI against its own spec host over stdio. Requested by flmnt (FLMNT-SCAF-10) | Sift 05537e6e; ADR-DRAFT (stdio-jsonrpc) decision 10 | post-M6 | SPEC-KIT-001 (draft, drafts/host-conformance) | spec'd (draft) |

## Verification state

- In a scratch worktree with the spec and contract at their home path and `feat.config.change.patch` applied:
  `feat lint` reported 54 specs with 0 errors (the draft-status notice only), `feat audit` found no errors, and
  `feat generate` compiled the suite. The scenarios are not run: the probe and the reference host are unbuilt, so the
  scenarios fail by construction until the build.
