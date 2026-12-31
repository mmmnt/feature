# A payload names a given execute's answer by index: `@given[i].response.<path>` on the input side (agreed)

Status: **AGREED** by the founder 2026-12-31. Asked "The spec tool's earlier-step reference, with the five recommended
answers ... Do you agree both as recommended?", the founder answered, verbatim: "yes" (flmnt decision
ff60b323-fbb2-550d-ac8f-2e3a172cf188). GI-Q1 to GI-Q5 are answered as recommended below: (1) `i` counts the given's
executes from 0; (2) a reference to an execute that has not run fails before the call; (3) no lint or generate check in
this change; (4) the exact string `@given[i].response.<path>` stops being sent as written, released as a minor; (5) the
three payload positions, given `execute`, `when:` and `deliver`, not seeds.

The drafts are home: SPEC-RT-009 at `packages/feat-runtime/harness-given-order.feat` (`status agreed`), corpus
exemplar #18 at `corpus/given-ref/`, the wording of `docs.change.patch` in `docs/grammar-reference.md`,
`docs/adr/ADR-0028-given-response-matcher.md`, `docs/adr/README.md` and `packages/feat-runtime/harness-deliver.feat`
(SPEC-RT-016), and `fixtures.change.patch` in `packages/feat-runtime/fixtures/harness/`. This file stays because the
spec's header cites it.

## The gap (verified against this repository at 20bca37)

Requested by flmnt (2026-12-31): a scenario creates an invite in given execute 0, uses its code in given execute 1, and
must send the same code again in the trigger. Today only the most recent execute's answer can be named in a payload.

- `packages/feat-runtime/src/harness.ts:73` `GIVEN_REF` matches only `@given.response.<path>`. `resolveGivenRefs`
  (`:83`) receives one response, the last (`givenResponse`), at its three call sites: a given execute (`:460`), the
  `when:` (`:491`) and each delivery (`:511`).
- The runtime already keeps every execute's answer: `givenBodies` (`:448`, pushed at `:462`), handed to the matcher
  for the prediction form (ADR-0028, SPEC-RT-012).
- A payload reference is a quoted string (the payload parser has no `@` form: an unquoted `@given[0]…` in a payload is
  `MALFORMED_SYNTAX` today, `parse.ts:151-187`). So `"@given[0].response.code"` parses, and is then **sent to the
  system as written**: the silent pass-through `resolveGivenRefs` was written to end (its own comment, `:78-81`).
- Ruled ground, not an accident: ADR-0028's context names the input side "`@given.response.<path>`" only, and SPEC-RT-012
  says "Unchanged: the input-side form". The grammar reference row (`docs/grammar-reference.md:475`) reads as if both
  forms were input-side references; this draft makes the code and the reference say the same thing.
- In this repository no payload carries `"@given[`: 0 specs, fixtures or tests change meaning.

## Domain delta

- **Write** (no new syntax): in a given `execute`, the `when:` or a `deliver` payload, a quoted string that is exactly
  `@given[i].response.<path>`.
- **Resolve** (harness, SPEC-RT-009 amended): replaced by the value at `<path>` in the response body of the given's
  i-th `execute`, 0-based, counting executes only, in written order: the index the matcher already uses. The unindexed
  form keeps reading the most recent execute before the payload.
- **Refuse**, before the call that carries the reference, an Error naming the anchor (CASE_THREW at the probe):
  - an index naming an execute that has not run before that payload (a later execute of the given, or past the last):
    `c1: '@given[1].response.code' references given execute 1, but 1 execute(s) ran before it.`
  - a path absent on that execute's body: `c1: '@given[0].response.inviteId' — given execute 0's response has no 'inviteId'.`
- **Unchanged**: the unindexed form and its messages; when each payload is resolved (a given execute's just before it
  is invoked; the trigger's and each delivery's inside the capture window, before the call); seeds (never resolved);
  the matcher; the parser and its IR (payload strings are data); lint, audit and generate; the language version.

The build also changes two test fixtures the new scenarios use (`fixtures.change.patch`, 46 lines): the response stub
(`fixtures/harness/stub.mjs`) answers an invoke's `answer` as its body and notes an invoke's `n` as `/<n>`, as a
delivery already is; the probe (`fixtures/harness/probe.mjs`) turns a case string `ref:given…` into `@given…`, because
the harness running SPEC-RT-009 itself would otherwise resolve an exact `@given…` string inside the probe's input.

## How it composes

- **With drafts/fault-before-given** (also amends SPEC-RT-009, at draft). No semantic interaction: `i` counts
  executes only, so a fault written among the given's lines never shifts an index. Both edit the same spec file;
  whichever is agreed second is rebased onto the first (its scenarios are appended, nothing is rewritten).
- **With outlines.** A placeholder fills a payload before the harness sees it, so `"@given[<i>].response.code"` works
  in an outline as any string does.
- **With the prediction form.** One index space for both sides: `@given[0]` in a payload and in a prediction name the
  same answer.

## Already promised (not reopened)

- ADR-0028 (founder ruling 5f05d5e1, "Agree as drafted"): the indexed form, its 0-based execute index in written order,
  "an unresolvable reference fails, never passes", body only (no status).
- ADR-0025 (founder ruling cd1ed65b): a given runs in written order; the n-th execute is `executes[n]`.
- The input-side `@given.response.<path>` and its loud failure (an Error naming the anchor, no call made with the
  literal), in place since before ADR-0028.

## Open questions

| # | Question | Options and trade-off | Recommendation |
|---|---|---|---|
| GI-Q1 | What does `i` count in a payload? | (a) the i-th **execute**, as the matcher counts. (b) the i-th given line, seeds and faults included: a seed has no answer, and `@given[1]` would name different calls in a payload and in a prediction. | **(a)** |
| GI-Q2 | A reference to an execute that has not run before the payload (a later one, or past the last). | (a) the case fails before that call, an Error naming the anchor, the reference and how many executes ran: what the unindexed form does with no execute, and the prediction form's "resolved to nothing" made a stop instead of a violation because a call cannot be made with no value. (b) send the call with the string and record a violation: the system receives a value the spec never meant. (c) exit 2 as a configuration error: it is the spec's mistake, not the config's. | **(a)** |
| GI-Q3 | Should lint or generate catch a bad index before run? | (a) not in this change: the parser keeps payload strings as data for both forms, and the prediction form is not checked statically either; a bad index fails the first run with a precise message. (b) add a lint ERROR now for payload references only: decidable from the IR (written order is known), but checks one side and not the other. (c) a separate item later: one lint rule for every given reference, payload and prediction, each index against the executes before it. | **(a) now, (c) as its own item if wanted** |
| GI-Q4 | A string that is exactly `@given[i].response.<path>` stops being sent as written. | It was the silent pass-through bug; no spec here carries one. A consumer relying on sending that literal is implausible. | **Accept; release as a minor (`feat(runtime)`)** |
| GI-Q5 | Positions. | (a) the three positions the unindexed form already resolves in: given execute, `when:`, `deliver`. (b) also seed values and fault details: a seed runs data into a store and is never resolved today; widening it is a separate change. | **(a)** |

## Evidence

The amended SPEC-RT-009 placed in `packages/feat-runtime/`, generated and run with `feat run --spec SPEC-RT-009`:

- main's harness and fixtures: 4 passed, 7 failed (the 4 existing scenarios pass unchanged);
- main's harness with the two fixture changes: 5 passed, 6 failed (every indexed scenario fails: the string is sent as
  written; the unindexed pin passes);
- a prototype of the harness change (about 20 lines in `resolveGivenRefs` and its three call sites) with the fixture
  changes: 11 passed, 0 failed, the calls strings and error messages exactly as predicted.

The prototype was discarded; nothing of it is committed. Exemplar #18's regenerated IR differs from the committed one
only by the appended scenario (the three existing scenarios are byte-identical).
