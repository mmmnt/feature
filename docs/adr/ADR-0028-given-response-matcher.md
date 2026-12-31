# ADR-0028 — the given's response as a matcher, `@given.response.<path>`

Status: Accepted (founder ruling 5f05d5e1, 2026-11-14, "Agree as drafted"; requested by flmnt, ruling 00fd1773,
"Ask Feature for it"). Built in SPEC-CORE-001 (amended) and SPEC-RT-012 (new).

## Context

`@given.response.<path>` exists today as an **input-side** reference only: an `execute`, `when:` or
`deliver` payload may name an id the system minted during setup. A prediction cannot. So a spec cannot say
that the answer to the `when:` relates to the answer the `given` produced:

- a retried command answers **the same** id the first call minted (`inviteId: @given.response.inviteId`);
- a second call draws **a different** secret than the first (`code: not @given.response.code`).

Neither value can be written as a literal (both are minted), `any` pins nothing, and `@<service>[i]` sees only
what the capture window records, which excludes the `given`'s own writes (INV-9). The consumer today proves
these facts in a unit test beside the spec, outside the evidence chain.

## Decision

1. `@given.response.<path>` becomes a **matcher** as well as an input-side reference, valid in any value
   block of a prediction (`response`, records) and as the operand of `not` (ADR-0027). It reads the response
   body of the **most recent preceding `execute`**, as the input-side form does.
2. `@given[i].response.<path>` names the response of the i-th `execute` of the `given`, 0-based, in written
   order (ADR-0025). `@given.response` is `@given[last]`.
3. A reference that cannot resolve is a **violation**, never a pass (ADR-0021): a `given` with no `execute`,
   an index out of range, a path absent on that response body. A `given` execute that was refused still has
   a response body; its `status` is not addressable (body only).
4. The IR is `{ "matcher": "givenRef", "index"?: <int>, "path": "<path>" }`; `index` absent means the last.
5. A violation names the reference as written and the value it resolved to:
   `expected @given[0].response.inviteId = "…", got "…"`; under `not`, `expected not @given.response.code (= "…"), got "…"`.

## Amendment: the indexed form in a payload

Status: accepted. Requested by flmnt (2026-12-31); agreed by the founder 2026-12-31, verbatim "yes", GI-Q1 to GI-Q5
as recommended (`drafts/given-index-input/RULINGS.md`).

The decision above made `@given[i].response.<path>` a matcher and left the input side as it was: a payload resolves
only `@given.response.<path>`, so the quoted string `"@given[0].response.code"` in a payload is sent to the system as
written. A scenario that creates an invite in given execute 0, uses its code in given execute 1 and sends the same code
again in the trigger cannot be written.

6. In the payload of a given `execute`, of the `when:` and of each `deliver`, a string that is exactly
   `@given[i].response.<path>` is replaced by the value at `<path>` in the response body of the given's i-th
   `execute` (0-based, executes only, written order), the index decision 2 gives the matcher.
7. In a payload the reference must name an `execute` that ran before it. An index naming a later execute or one past
   the last, or a path absent on that body, fails the case before the call is made, with an error naming the anchor,
   as an unresolvable `@given.response.<path>` in a payload does today. It is a failure, never a pass (decision 3),
   and never a call made with the string unresolved.
8. The parser and lint do not read payload strings (payloads are data), for either form; a static check of every
   given reference, in a payload and in a prediction, is a separate question.

Rejected for the amendment: counting every given line (seeds and faults too) for `i` (a seed has no answer, and the
matcher would count differently); a bare, unquoted `@given[i]…` in a payload (a new data syntax for one reference,
where the unindexed form is already a quoted string); sending the call and recording a violation (the system would
receive a value the spec never meant).

## Rejected alternatives

- **Named captures** (`when (capture as first): …`, `@first.code`): more general, but a second naming
  scheme beside `@when` / `@given` / `@<service>`, and a scenario has one `when:` by construction; the
  `given`'s executes are the only earlier calls a scenario has.
- **Capturing the `given`'s writes** (dropping INV-9 for executes): would change every existing
  prediction's capture set.

## Out of scope

A **transform** (e.g. "this field is the SHA-256 of that response's code") is not a reference, and the language
excludes transform functions by design (§5.1b, DP-3). A system's random draws become predictable literals by
seeding instead (ADR-0029, founder ruling 5f05d5e1, "Seedable randomness").
