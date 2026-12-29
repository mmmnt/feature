---
"@mmmnt/feat-adapter-redis": minor
---

EXT-15: with `options.proxy` (`api`, `upstream`, `name?`, `metrics?`), the Redis adapter opens a per-namespace Toxiproxy proxy `feat-<ns>-redis` through `@mmmnt/feat-fault-proxy` and its fault catalog holds `Connection` `Timeout`, `ConnectionReset` and `Partition`, until reset only (SPEC-ADPRDS-003; SPEC-ADPRDS-001 amended: the catalog is empty only without the option). A count, the timed form, another operation, or any fault without the option is `FAULT_UNSUPPORTED`; `reset()` disarms the proxy before it unlinks the namespace.
