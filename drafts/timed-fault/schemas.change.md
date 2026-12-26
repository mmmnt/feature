# Schema changes (DRAFT)

Applied at build, with the specs that pin them.

## `schemas/builtspec.schema.json`, `#/definitions/fault` (SPEC-CORE-001; corpus re-validated)

Add the property

    "forMs": { "type": "integer", "minimum": 1, "description": "A timed fault: held for this many milliseconds of wall time after its arm is acknowledged, then healed by the adapter that owns it (ADR-0023 amendment). Present only with times \"reset\"." }

and the clause

    "if": { "required": ["forMs"] }, "then": { "properties": { "times": { "const": "reset" } } }

Every existing IR stays valid: `forMs` is absent from all of them.

## `schemas/feat-host-protocol.schema.json` and its packaged copy `adapters/stdio-jsonrpc/schemas/` (SPEC-RPC-001)

The `fault` request's params gain `"forMs": { "type": "integer", "minimum": 1 }`. The existing `not` clause
(times with untilReset) is joined, under `allOf`, by two more: forMs with times, and forMs with untilReset. The
description gains: "forMs holds the fault on every matching call until that many milliseconds of wall time have
passed since the host answered this request, then drops it; reset drops it earlier." The version stays 2.
`schema-sync.test.ts` keeps the two copies byte-identical.

## Contracts in this folder

- `packages/feat-runtime/harness-faults.contract.json`: HarnessError.code gains `FAULT_OVERLAP`.
- `adapters/stdio-jsonrpc/transport.contract.json`: ArmResult gains `hostSawForMs` (integer ≥ 1); every existing
  ArmResult prediction states it `absent` (ADR-0038).
- `packages/feat-analyze/lint-fault-overlap.contract.json`: new, for SPEC-ANL-002.
- `adapters/fault-proxy/fault-proxy.contract.json`: unchanged (the new probe steps are script text).

## Not drafted here: SPEC-GRM-001 (the TextMate grammar)

The precedent (c457e30, ADR-0030) carries a language change's SPEC-GRM-001 amendment at build: `for` and its
`<n>ms` / `<n>s` are scoped as a keyword and a number in the fault line, as `once`, `times` and `until reset` are.
Question Q6 of RULINGS.md asks whether that rides with this build.
