// Reprobase State Adapter for this repository (docs/state-format.md). Copy to .reprobase/adapter.mjs.
//
// `reprobase run` hands it a capsule's minimal customer state and scenario. Run the scenario
// against THIS checkout's code and return { ok: true } or { ok: false, failure }. Return failures,
// never throw them: a throw is reported as the harness breaking, not as the bug.
//
// Replace the import with your app's own entry point. The store's adapter is the reference.
import { runScenario } from '../src/reprobase-adapter.js';

export default {
  builds: ['local'],
  run: (state, scenario) => runScenario(state, scenario),
};
