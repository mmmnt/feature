// The probe behind `ObserveNeo4jWriteFault` (SPEC-ADPNEO-006). Part of the build, inside touches, not shipped.
//
// It runs probe.mjs's script language against the server the input names:
//   triggers     (default) the pinned Community image with APOC Core, triggers enabled, a 100 ms trigger refresh
//   slowRefresh  the same with a day's refresh, so an installed trigger never takes hold within an arm bound (WF-4)
//   plain        SPEC-ADPNEO-001's container, with no APOC
// `writeFault` (default true) sets options.writeFault, with `armTimeoutMs` when given.
//
// The trigger servers live in this module, not in probe.mjs, so only this spec's suite starts them: the handler
// loads a route's module in the suite's setup (SPEC-ADPHND-003), and every one-time start-up below runs then.
import { neo4jServerOf, runWriteFault } from "./probe.mjs";

export function observeWriteFault(input) {
  const kind = input.server ?? "triggers";
  const options =
    input.writeFault === false ? {} : { writeFault: input.armTimeoutMs !== undefined ? { armTimeoutMs: input.armTimeoutMs } : {} };
  return runWriteFault(input, neo4jServerOf(kind), options);
}

await Promise.all([neo4jServerOf("triggers"), neo4jServerOf("slowRefresh")]);
