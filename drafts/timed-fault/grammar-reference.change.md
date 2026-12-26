# Grammar reference change (DRAFT) — `docs/grammar-reference.md`, the `fault` row and the paragraph after it

Applied when the founder flips this folder. Nothing else in the reference changes.

## The row (§ given lines, `fault (ADR-0023)`)

Form, replacing the current one:

    fault <service> <Operation> <Fault> [{ <json> }] [once | times <n> | until reset | for <n>ms | for <n>s]

The row's text gains, after "or every call until the case ends (`until reset`).":

> `for <n>ms` / `for <n>s` (`n` ≥ 1, an integer: no sign, no fraction, no other unit) holds the fault on every call
> until that much wall time has passed since its arm was acknowledged, and then the adapter that owns it heals it;
> the capture window stays open until it has healed (ADR-0023 amendment "Timed faults"). It is exclusive with the
> other counts.

and the IR sentence becomes:

> The IR is `given.faults[]` = `{ service, operation, fault, detail?, times, forMs? }`, `times` always present (`1`,
> `n`, or `"reset"`); a timed fault is `times: "reset"` with `forMs` in milliseconds.

## The paragraph after the table

"An adapter declares a catalog of the faults it can produce and the counts each accepts (`once`, `times`, `reset`; an
array of fault names declares all three)" becomes "... the counts each accepts (`once`, `times`, `reset`, `for`; an
array of fault names declares the first three, never `for`)". After "is `FAULT_UNSUPPORTED` before the case has any
effect." add: "A timed fault beside any other fault on the same service and operation in one case is
`FAULT_OVERLAP`: a lint error, and refused at preflight before any effect."
