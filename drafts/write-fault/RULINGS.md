# EXT-20, a write-unavailable graph fault: feature request and rulings workshop

Requested by flmnt for its rank 217 (the failed fold). Its FLMNT-SPEC-SRV-006 facts scenario
(`subgraph_silent_graph_facts.feat`: the read answers, then a fact's fold fails) needs a graph fault that refuses
writes and lets reads answer. The flmnt founder ruled on 2026-12-27, verbatim "(ii) New Feature EXT" (flmnt decision
cc1c5773-c480-5767-b49b-5bf0ba9ceeed), on flmnt's FD-9 (`docs/drafts/failed-fold/README.md`, flmnt #580). The ruling
rejected reusing `Write UNIQUE_CONSTRAINT_VIOLATION` and rejected a named gap. Status: **AGREED** by the founder
2026-12-27: WF-1 to WF-7 as recommended, verbatim "agreed on all" (flmnt decision 64bb4225-75ef-5a43-819b-9033506bce76),
and WF-8 and WF-9 below as recommended (flmnt decision 9362aa9e-7780-5aef-9e73-3f6c3382c5a7). EXT-20.

The drafts are home (the table names where they were staged): SPEC-ADPNEO-006 at `adapters/neo4j/write-fault.feat` with its contract, the
ADR-0023 amendment in `docs/adr/ADR-0023-adapter-interface-v2.md`, the SPEC-ADPNEO-001 lines in `adapters/neo4j/observe.feat`, and the
route `ObserveNeo4jWriteFault` in `feat.config.json` (its module is `adapters/neo4j/fixtures/write-fault-probe.mjs`, so only this spec's
suite starts the trigger containers). This file stays because the spec's header cites it.

Drafts that were in this folder:

| File | What it is |
|---|---|
| `adapters/neo4j/write-fault.feat` + `.contract.json` | SPEC-ADPNEO-006, new: the fault, its arm and reset, every refusal |
| `adapters/neo4j/observe.change.md` | the two lines of SPEC-ADPNEO-001 (and the README) that change with it; no scenario changes |
| `ADR-0023-AMENDMENT-DRAFT.md` | the amendment item and its rejected alternatives |
| `feat.config.change.patch` | the probe route `ObserveNeo4jWriteFault` |

Unchanged, and why: the grammar, the IR and the Host Protocol (the grammar already takes the operation and the fault
from the adapter's vocabulary, and the protocol's `kind` is a free string); `@mmmnt/feat-fault-proxy` and SPEC-FPX-001
(a TCP proxy cannot split reads from writes: §Feasibility); the stdio adapter; the Kurrent adapter.

## Feasibility (the open problem the ruling named)

The question: Bolt carries reads and writes on one connection, so a TCP proxy (Toxiproxy, SPEC-FPX-001) cannot
refuse one and pass the other. What can, against the servers this adapter supports (Neo4j **Community**: Feature's
tests pin `neo4j:2026.01.4-community`; flmnt's harness pins Neo4j 5.26 community by digest, FLMNT-ADR-013)?

| Route | Finding | Verdict |
|---|---|---|
| The adapter sets READ access mode | The adapter owns only its instrument driver (`adapters/neo4j/src/index.ts`: "The adapter's own (instrument) driver is connected to the product directly"). Access mode is the client's declaration on its own driver; nothing the adapter sets reaches the system's transactions | not possible |
| A Bolt-aware proxy refusing BEGIN/RUN without `mode: "r"` | (1) Clients need not declare reads. flmnt's driver, neo4rs 0.9.0-rc.11, sends `Graph::execute` as `Operation::Write` (BEGIN's mode defaults to `"w"`), and flmnt's store reads through `execute` (`crates/flmnt-stores/src/neo4j.rs`, `rows`), so the proxy would refuse the reads. Classifying by Cypher text is a Cypher parser in a proxy. (2) flmnt's Bolt is TLS (`bolt+s://`, `server.bolt.tls_level=REQUIRED` in its compose), so the proxy must terminate TLS with a certificate the system trusts | feasible only as a TLS-terminating Bolt state machine, and still wrong for flmnt's reads |
| `ALTER DATABASE ... SET ACCESS READ ONLY` | Enterprise Edition (Operations Manual 5, "Alter databases") | not on Community |
| `server.databases.read_only` | Dynamic, not marked Enterprise; but its runtime setter `dbms.setConfigValue` is Enterprise Edition. On Community it takes a restart, during which reads fail as well. And it is database-wide, and Community has one user database, so it reaches every namespace in the run | not usable |
| Existence or type constraint on `ns_<ns>` | Would refuse every write in the namespace, but both are Enterprise; Community has uniqueness constraints only (today's `UNIQUE_CONSTRAINT_VIOLATION`, rejected as FD-9 (i)) | not on Community |
| Hold a lock the system's writes wait on | The lock acquisition timeout is unbounded by default: the write hangs rather than fails. The adapter README already declines lock faults for this reason | rejected |
| The adapter tells the system's spec host to refuse its own writes | The graph refuses nothing; it is the unit tier's imitation run at the integration tier | rejected (verify the thing, not a proxy) |
| **A before-commit APOC trigger the adapter installs, conditioned on `ns_<ns>`** | APOC Core 5 ships `apoc.trigger.install(db, name, statement, selector, {phase: 'before'})`, run on the system database; a `before` trigger runs inside the committing transaction, and a statement that fails (`apoc.util.validate`) fails the commit. Reads commit nothing, so they answer. The condition names the namespace label, so other namespaces commit (the isolation the unique-constraint fault keeps). Needs `apoc.trigger.enabled=true`; installs are eventually consistent on `apoc.trigger.refresh` (default 60000 ms), so the store must set it short and the adapter decides the arm by evidence | **feasible on Community; recommended (WF-1 (a))** |

Verified from code and the vendor's documentation, not by running a container (no container was started for this
draft). Still to verify at the build, in its container slot: that a failing `before` statement aborts the commit on
both pinned servers, and the error code the system then sees (believed `Neo.ClientError.Transaction.TransactionHookFailed`);
whether the pinned images carry APOC Core locally (believed under `/var/lib/neo4j/labs`, so `NEO4J_PLUGINS='["apoc"]'`
needs no network; the Docker page documents a download) and accept `NEO4J_apoc_trigger_*` settings from the
environment. If either fails, the build halts and this draft returns to the founder.

### How flmnt's unit spec host honours the same fault

`crates/flmnt-feat-host/src/host.rs` already keeps armed faults per service and matches them by kind and detail
(`fault(service, operation, at)`); graph writes go through `graph_upsert` and `graph_edge`, which call
`graph_answers()` today. flmnt's share, in rank 217's build (like TF-7 for EXT-19): both write paths also refuse when
`self.fault(GRAPH_SERVICE, "Write.Unavailable", ...)` matches, with the error the store gives a refused commit; the
read paths (`graph_heads` and the others) never consult it; engine's `feat.config.json` adds
`"Write": { "Unavailable": ["reset"] }` to the graph's catalog. The integration tier's `feat.integration.json` sets
`options.writeFault: {}` on the graph service, and the harness's Neo4j must run APOC Core with triggers enabled
(WF-7, flmnt's to rule). The facts file's line becomes `fault graph Write Unavailable until reset`.

## Domain delta

| Kind | Name | What it does | Where the system says no |
|---|---|---|---|
| Catalog entry | `Write.Unavailable`, `["reset"]` | Present only with `options.writeFault` | `FAULT_UNSUPPORTED` without the option ("not in the catalog") |
| Option | `options.writeFault { armTimeoutMs? }` | Declares the server can install triggers; setup proves it on the instrument's connection, writing nothing | `OPTIONS_INVALID` at setup when APOC Core is absent or triggers are disabled |
| Arm | `fault(Write.Unavailable)` | Installs `feat_<ns>_write` (phase before), then commits a probe node (`ns_<ns>`, `__feat_probe`) until the server refuses it, bounded by `armTimeoutMs` | `FAULT_UNSUPPORTED` for `once`, `times`, `for` or any detail, before any effect; WF-4 for an arm never observed |
| Effect under the fault | the server refuses the commit | Any transaction that creates, changes or deletes a namespaced node, assigns or removes the label, or creates or deletes a relationship with a namespaced end; nothing of it is stored | — |
| Reads under the fault | answer | Reads commit nothing; the adapter's capture, settle and state read keep working | — |
| Coexistence | with `UNIQUE_CONSTRAINT_VIOLATION` | The trigger exempts the fault placeholder (`__feat_fault`), so the constraint fault still arms beside it | — |
| Reset | drop the trigger first | Then wait, by the same evidence, until a probe commits (and delete it), then SPEC-ADPNEO-001's reset | — |
| Reporting | the probe node | Never reported by a capture or a read; `firedFaults` stays unimplemented | — |

No new error code, no new count word, no grammar, IR or protocol change.

## Refusal stories (each is a scenario in SPEC-ADPNEO-006)

1. `Write.Unavailable` on an adapter configured without `options.writeFault`: `FAULT_UNSUPPORTED`, "not in the catalog".
2. `once` or `times 2`: `FAULT_UNSUPPORTED` naming the count (ruling c7af7871: an undeclared count).
3. `for 1500ms`: `FAULT_UNSUPPORTED` naming `for` (WF-2; TF-5: a fault an adapter cannot time).
4. Any detail: `FAULT_UNSUPPORTED`, "takes no detail".
5. `options.writeFault` against a server with no APOC triggers: `OPTIONS_INVALID` at setup, naming `apoc.trigger`.
6. Every refusal has no effect: `filesystem has []`, and nothing is installed (the checks run before the install).

## 1. What is already promised

- The flmnt ruling, quoted above (cc1c5773): a new Feature EXT, for example `Write Unavailable` on the Neo4j
  adapter; rank 217 waits on its drafts, the founder's flip, the build, the release and flmnt's pin; feasibility to
  be settled here.
- FD-9's sketch (flmnt #580): "the Neo4j adapter declares a write-scoped graph fault, `Write Unavailable` (`until
  reset`, `for`), under which every write transaction the system opens on the namespace fails as a transient error,
  reads answer, and the capture reports nothing of it". WF-2 and WF-3 differ from it on `for` and "transient", with
  the reasons.
- The doctrine: verify the thing, not a proxy (the graph refuses, not the system); halt, don't guess (the build
  halts if the trigger route fails its container check).

## 2. What earlier rulings already answer (not asked again)

| Item | Answer | Ref |
|---|---|---|
| A catalog declares its counts; an undeclared count is refused | `FAULT_UNSUPPORTED` before any effect | ruling c7af7871 |
| A namespace-scoped fault on a shared Community database | scope it by the namespace label, so it cannot touch another namespace | founder 2026-11-09, "Neo4j both A" (the unique-constraint fault) |
| A probe or arm decides by events, with a fixed bound only for an absence | the arm and reset wait on the server's own answer to a probe write | owner ruling 15 (2026-11-25) |
| The host protocol's shape | unchanged; `kind` is any non-empty string and the detail is matched per call | Fault shape C (2026-11-13); EXT-19 kept version 2 |
| A fault an adapter cannot time | `FAULT_UNSUPPORTED` | TF-5, EXT-19 |
| Container-bound adapter specs build in a container slot | as EXT-19's build 2 did | EXT-19 Q8 (a) |

## 3. The questions (open)

| # | Question | Trade-off | Recommendation |
|---|---|---|---|
| WF-1 | The mechanism. | (a) An APOC Core before-commit trigger the adapter installs, conditioned on `ns_<ns>`: a real refusal by the graph, namespace-scoped, Community-capable; costs a store requirement (APOC Core, triggers on, short refresh) and an eventually consistent install. (b) A TLS-terminating Bolt-aware proxy: no store requirement, but it refuses flmnt's reads (neo4rs sends them as writes) unless it parses Cypher, and it must hold a certificate the system trusts. (c) Server read-only: Enterprise-only at runtime, database-wide. (d)–(f) as §Feasibility. | (a). |
| WF-2 | Name, detail and counts. | `Write Unavailable`, no detail, `until reset` only. A `for` count was in FD-9's sketch, but the trigger's removal takes effect on the next refresh, so a timed heal could not be held to its deadline (TF-3's wall-time promise). A detail (a label to narrow the refusal) has no consumer. | As drafted: `Write Unavailable`, no detail, `reset` only; `for` and a detail wait for a consumer. |
| WF-3 | What the system sees. | FD-9's sketch said "fails as a transient error". A trigger's refusal is a client error (believed `TransactionHookFailed`), and Community has no way to answer a transient one. flmnt's facts scenario predicts the response, `log has` and `graph has []`, none of which reads the error's class. | Promise "refused by the server, nothing stored"; promise no error class. |
| WF-4 | An arm the server never confirms within `armTimeoutMs`. | (a) A new refusal, `FAULT_ARM_TIMEOUT`, after the adapter removes the trigger: honest, but its scenario must starve the refresh, which needs a third container. (b) Reuse `NEO4J_UNREACHABLE`: no new code, but it misnames a server that answered. (c) Wait without a bound: hangs a run on a misconfigured refresh. | (a), with a container whose `apoc.trigger.refresh` exceeds the bound. Folded in: the enforce line, `server: "slowRefresh"` (refresh 86400000 ms), `armTimeoutMs` in the input, and two scenarios. |
| WF-5 | How the adapter learns the server can do it. | (a) An explicit `options.writeFault`, proved at setup, `OPTIONS_INVALID` if not: the spec's meaning never depends on the server it meets. (b) Detect and declare silently: no option, but the catalog changes with the server. | (a). |
| WF-6 | Release and build. | Only `@mmmnt/feat-adapter-neo4j` changes (a minor, released with every `@mmmnt/feat*` package at the next version, as for 0.19.0). The build is container-bound. | One build, in a container slot; flmnt pins the release. |
| WF-7 | flmnt's harness store (flmnt's to rule, staged in its FD-9). | (a) The integration run stacks a compose overlay that gives `flmnt-neo4j` APOC Core and triggers: the served node's store is unchanged. (b) The node's store always runs them: one store shape, but a plugin and an enabled trigger surface in every served node for a test's sake. | (a). |

## 4. Rulings from the build's container check (2026-12-27)

L79's feasibility run on both pinned servers (neo4j:2026.01.4-community and 5.26.33-community) confirmed the
mechanism: APOC Core ships in the image under /var/lib/neo4j/labs and is enabled by `NEO4J_PLUGINS='["apoc"]'`,
`NEO4J_apoc_trigger_enabled=true` and `NEO4J_apoc_trigger_refresh` (the entrypoint writes them to apoc.conf); a
failing `before` trigger aborts the commit with `Neo.ClientError.Transaction.TransactionHookFailed` (retriable false;
gqlStatus 50N00 on 2026.01.4, 50N42 on 5.26.33); reads and other namespaces commit. It raised two questions:

| # | Question | Ruling |
|---|---|---|
| WF-8 | With both faults armed on orderId o1, a create of o1 fails with `ConstraintValidationFailed` (the uniqueness check runs at the statement, before the commit hook), so "a unique-constraint fault still arms beside it" could not predict `WRITE_REFUSED` for it. | "Create o1 and o2 (Recommended)": the scenario creates o1 then o2 and predicts `create:a!CONSTRAINT_VIOLATION create:a!WRITE_REFUSED`. |
| WF-9 | reset() waits until a probe commits, with no bound stated. | "Bound by armTimeoutMs (Recommended)": at most armTimeoutMs, then FAULT_ARM_TIMEOUT naming reset. |

## Verification state

- Nothing is built. `feat lint` and `feat audit` over this folder, with main f530f0d's config plus
  `feat.config.change.patch` in a scratch copy: 1 spec, 0 errors, 0 warnings at lint; at audit only the expected
  warnings (no generated test file, status draft). The scenarios are red by construction until the build.
- SPEC-ADPNEO-006 carries `status draft`. No agreed spec is edited in place.
