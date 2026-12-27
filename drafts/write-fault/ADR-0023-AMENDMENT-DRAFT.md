# ADR-0023 amendment draft: a write-unavailable graph fault (DRAFT)

Status: agreed by the founder 2026-12-27 ("agreed on all", flmnt 64bb4225; WF-8, WF-9, flmnt 9362aa9e). Appended to `docs/adr/ADR-0023-adapter-interface-v2.md` as "Amendment: a write-unavailable graph
fault" only when the founder agrees the drafts in `drafts/write-fault/` (WF-1 to WF-7 of the README).

## The amendment item

- **`Write.Unavailable` on the Neo4j adapter** (flmnt FD-9 (ii), the flmnt founder 2026-12-27, verbatim "(ii) New
  Feature EXT", flmnt decision cc1c5773-c480-5767-b49b-5bf0ba9ceeed): with `options.writeFault`, the adapter's
  catalog gains `Write: { Unavailable: ["reset"] }`. Armed, every transaction that writes in the namespace (creates,
  changes or deletes a node carrying `ns_<ns>`, assigns or removes that label, creates or deletes a relationship with
  a namespaced end) is refused by the server at commit, and nothing of it is stored; every read answers; another
  namespace's writes commit. The mechanism is a before-commit trigger of APOC Core that the adapter installs, scoped
  by its condition to the namespace label (SPEC-ADPNEO-006). The arm and the reset are decided by evidence (owner
  ruling 15): a probe write the server refuses, then one it accepts, each bounded by `armTimeoutMs`. The fault takes
  no detail and declares no count but `reset`. No grammar, IR or Host Protocol change: the fault line is
  `fault <service> Write Unavailable until reset`, which the grammar already admits (the operation and the fault are
  the adapter's vocabulary).

## Rejected alternatives

- **The adapter declares READ access mode.** Access mode is the client's declaration on its own driver. The adapter
  owns only its instrument driver; the system's driver is the system's. Nothing the adapter sets on its session
  reaches the system's transactions.
- **A Bolt-aware proxy that refuses BEGIN or RUN without `mode: "r"`.** Two reasons, each enough. (1) A client does
  not have to declare its reads: the Rust driver flmnt pins (neo4rs 0.9.0-rc.11) sends `Graph::execute` as
  `Operation::Write`, with BEGIN's mode `"w"` by default, and flmnt reads through `execute`; the proxy would refuse
  the reads the fault must leave answering. Classifying by the Cypher text instead is a Cypher parser in a proxy.
  (2) The consumer's Bolt is TLS (`bolt+s://`, `server.bolt.tls_level=REQUIRED`): a proxy that reads messages must
  terminate TLS with a certificate the system trusts. Toxiproxy passes TLS through because it never reads a byte.
- **Server-side read-only.** `ALTER DATABASE ... SET ACCESS READ ONLY` is Enterprise Edition (Operations Manual 5,
  "Alter databases"). `server.databases.read_only` is a dynamic setting, but the only runtime setter,
  `dbms.setConfigValue`, is Enterprise Edition (Operations Manual 5, procedures); on Community it takes a restart,
  during which reads fail too. And a database-wide switch reaches every namespace: Community has one user database.
- **Holding a lock the system's writes wait on.** The default lock acquisition timeout is unbounded, so the write
  hangs instead of failing; the adapter's README already declines lock faults for that reason.
- **A property-existence or property-type constraint on the namespace label.** Either would refuse any write in the
  namespace, but both are Enterprise Edition; Community has uniqueness constraints only, which refuse one value
  (`UNIQUE_CONSTRAINT_VIOLATION`, the alternative flmnt's founder rejected as (i)).
- **The adapter delegates the fault to the system's spec host,** which then refuses its own graph writes. The graph
  would not be refusing anything: it is the unit tier's imitation, run at the integration tier.
- **Detecting the trigger capability and declaring the fault silently when present.** A spec's meaning would depend
  on the server it happened to meet. The option is explicit, and setup refuses it when the server cannot honour it.
