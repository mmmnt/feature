# SPEC-ADPNEO-001 and the adapter's README: the lines that change with SPEC-ADPNEO-006 (DRAFT)

SPEC-ADPNEO-001 (`adapters/neo4j/observe.feat`, agreed) is not re-staged whole: none of its scenarios change. At the
build, two lines change, under an amendment header naming this EXT and the founder's flip.

1. `construct:`, the catalog sentence. Today:

   > Declare `observes = { diff: "snapshot", state: true }` and the fault catalog `{ Write: {
   > UNIQUE_CONSTRAINT_VIOLATION: ["reset"] }, Connection: { ... } }` (Connection only with `options.proxy`).

   Becomes:

   > ... `{ Write: { UNIQUE_CONSTRAINT_VIOLATION: ["reset"], Unavailable: ["reset"] }, Connection: { ... } }`
   > (Unavailable only with `options.writeFault`, SPEC-ADPNEO-006; Connection only with `options.proxy`).

   And the Options sentence gains `writeFault`.

2. `reset()`: "drop the namespace's fault constraints" becomes "drop the namespace's fault triggers
   (SPEC-ADPNEO-006), then its fault constraints".

`adapters/neo4j/README.md`, "Not offered": "a read-only mode (database access control is not assumed in Community)"
stays true of the database and gains a pointer: the namespace-scoped `Write.Unavailable` of SPEC-ADPNEO-006, which
needs a server with APOC Core and triggers enabled. The package description gains "and a write-unavailable fault".
