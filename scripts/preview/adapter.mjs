// Reprobase State Adapter for the local preview (docs/state-format.md), used by `npm run demo:fix`.
//
// `reprobase run --build local` hands it a capsule's minimal customer state. "local" is the code at
// this checkout: Ledgerly Pay with the payment fixes in (release 1.5). Any other build name runs that
// release, so `--build 1.4` shows the capsule still failing on the old code.
import { payInvoice } from '../../packages/store/src/runner.ts';

export default {
  builds: ['local', '1.4', '1.5'],
  run: (state, _scenario, build) => payInvoice(state, build === 'local' ? '1.5' : build),
};
