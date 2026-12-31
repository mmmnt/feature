# @mmmnt/feat-adapter-redis

## 0.23.0

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-fault-proxy@0.23.0
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.23.0
  - @mmmnt/feat-types@0.23.0

## 0.22.0

### Minor Changes

- [#50](https://github.com/mmmnt/feature/pull/50) [`64596eb`](https://github.com/mmmnt/feature/commit/64596eb173d781dd1d22f99885139da1a32bb20f) Thanks [@listenrightmeow](https://github.com/listenrightmeow)! - EXT-15: with `options.proxy` (`api`, `upstream`, `name?`, `metrics?`), the Redis adapter opens a per-namespace Toxiproxy proxy `feat-<ns>-redis` through `@mmmnt/feat-fault-proxy` and its fault catalog holds `Connection` `Timeout`, `ConnectionReset` and `Partition`, until reset only (SPEC-ADPRDS-003; SPEC-ADPRDS-001 amended: the catalog is empty only without the option). A count, the timed form, another operation, or any fault without the option is `FAULT_UNSUPPORTED`; `reset()` disarms the proxy before it unlinks the namespace.

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-fault-proxy@0.22.0
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.22.0
  - @mmmnt/feat-types@0.22.0

## 0.21.0

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.21.0
  - @mmmnt/feat-types@0.21.0

## 0.20.0

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.20.0
  - @mmmnt/feat-types@0.20.0

## 0.19.0

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.19.0
  - @mmmnt/feat-types@0.19.0

## 0.18.1

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.18.1
  - @mmmnt/feat-types@0.18.1

## 0.18.0

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.18.0
  - @mmmnt/feat-types@0.18.0

## 0.17.1

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.17.1
  - @mmmnt/feat-types@0.17.1

## 0.17.0

### Patch Changes

- Updated dependencies []:
  - @mmmnt/feat-adapter-stdio-jsonrpc@0.17.0
  - @mmmnt/feat-types@0.17.0
