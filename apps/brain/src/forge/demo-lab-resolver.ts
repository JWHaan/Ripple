/**
 * `@forge/resolver` adapter for the Reprobase Demo Lab global page. The viewer comes only from the
 * Forge invocation context. Builder state is decoded and normalised on every call.
 */
import ResolverExport from '@forge/resolver';
import { decodeValue, errorMessage, parseAccountId, type AccountId } from '@ripple/contracts';
import { BUILDER_MAX_SEED } from '@ripple/demo-saas';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { builderView, demoCheckout, demoStore, fileBug, labView, placeOrder, resetDemo, resetStore, runAndEscalate, seedDemo, shipFix, signInAs, storeView, surprise, type DemoLabDeps } from '../demo-lab.ts';
import type { DemoLabResolverApi, DemoLabResult, DemoLabView } from '../ui-contract.ts';
import { demoLabSource } from '../demo-lab.ts';
import { capsuleDepsFor, currentMode } from './capsule-store.ts';
import { demoJira } from './demo-jira.ts';
import { demoLabStore } from './demo-lab-store.ts';

type ResolverClass = typeof ResolverExport;
/** See admin-resolver.ts: `@forge/resolver` is CommonJS and needs the `.default` unwrap under ESM. */
const Resolver: ResolverClass = (ResolverExport as unknown as { readonly default?: ResolverClass }).default ?? ResolverExport;

const invocation = z.object({ accountId: z.string() });

function viewerOf(context: unknown): AccountId | null {
  const decoded = decodeValue(invocation, context);
  return decoded.ok ? parseAccountId(decoded.value.accountId) : null;
}

const bug = z.enum(['bug1', 'bug2', 'bug3']);
const builderState = z.object({
  bug,
  seed: z.number().int().min(1).max(BUILDER_MAX_SEED),
  overrides: z.record(z.string().max(120), z.number().int().min(0).max(50)).refine((record) => Object.keys(record).length <= 100, 'too many overrides'),
});
const projectKey = z.string().min(1).max(20);
const build = z.string().min(1).max(40);

const NOT_SIGNED_IN = 'Reprobase could not identify you in this Jira session.';
const unavailable = (message: string): DemoLabView => ({ status: 'UNAVAILABLE', message });
const failed = (message: string): DemoLabResult => ({ ok: false, message, view: unavailable(message) });

async function deps(): Promise<DemoLabDeps> {
  const store = demoStore();
  return { capsules: capsuleDepsFor(demoLabSource(demoLabStore, store)), lab: demoLabStore, jira: demoJira, store, checkout: demoCheckout, mode: await currentMode(), random: () => randomInt(0, 2 ** 31) / 2 ** 31 };
}

async function act(context: unknown, name: string, run: (viewer: AccountId) => Promise<DemoLabResult>): Promise<DemoLabResult> {
  const viewer = viewerOf(context);
  if (viewer === null) return failed(NOT_SIGNED_IN);
  try {
    const result = await run(viewer);
    console.log(`demo lab ${name}: ${result.message}`);
    return result;
  } catch (cause) {
    console.error(`demo lab ${name} failed`, errorMessage(cause));
    return failed('Reprobase hit an internal error.');
  }
}

const resolver = new Resolver()
  .define<unknown, DemoLabResolverApi['getLab']['result']>('getLab', async ({ context }) => {
    if (viewerOf(context) === null) return unavailable(NOT_SIGNED_IN);
    try {
      return await labView(await deps());
    } catch (cause) {
      console.error('demo lab getLab failed', errorMessage(cause));
      return unavailable('Reprobase hit an internal error loading the Demo Lab.');
    }
  })
  .define<unknown, DemoLabResolverApi['seed']['result']>('seed', async ({ context, payload }) =>
    act(context, 'seed', async (viewer) => {
      const decoded = decodeValue(z.object({ projectKey }), payload);
      return decoded.ok ? seedDemo(await deps(), decoded.value.projectKey, viewer) : failed('Pick a project.');
    }),
  )
  .define<unknown, DemoLabResolverApi['reset']['result']>('reset', async ({ context }) => act(context, 'reset', async () => resetDemo(await deps())))
  .define<unknown, DemoLabResolverApi['builder']['result']>('builder', async ({ context, payload }) => {
    const decoded = decodeValue(z.object({ state: builderState }), payload);
    return viewerOf(context) === null || !decoded.ok ? null : builderView(decoded.value.state);
  })
  .define<unknown, DemoLabResolverApi['surprise']['result']>('surprise', async ({ context, payload }) => {
    const decoded = decodeValue(z.object({ bug }), payload);
    return viewerOf(context) === null || !decoded.ok ? null : surprise(await deps(), decoded.value.bug);
  })
  .define<unknown, DemoLabResolverApi['runScenario']['result']>('runScenario', async ({ context, payload }) => {
    const viewer = viewerOf(context);
    const decoded = decodeValue(z.object({ state: builderState, build, projectKey: z.string().max(20) }), payload);
    if (viewer === null || !decoded.ok) return null;
    try {
      const result = await runAndEscalate(await deps(), decoded.value.state, decoded.value.build, decoded.value.projectKey, viewer);
      if (result?.escalation) console.log(`demo lab escalation: ${result.escalation.message}`);
      return result;
    } catch (cause) {
      console.error('demo lab runScenario failed', errorMessage(cause));
      return null;
    }
  })
  .define<unknown, DemoLabResolverApi['fileBug']['result']>('fileBug', async ({ context, payload }) =>
    act(context, 'fileBug', async (viewer) => {
      const decoded = decodeValue(z.object({ state: builderState, projectKey }), payload);
      return decoded.ok ? fileBug(await deps(), decoded.value.state, decoded.value.projectKey, viewer) : failed('Unreadable builder state.');
    }),
  )
  .define<unknown, DemoLabResolverApi['getStore']['result']>('getStore', async ({ context }) => {
    if (viewerOf(context) === null) return null;
    try {
      return await storeView(await deps());
    } catch (cause) {
      console.error('demo lab getStore failed', errorMessage(cause));
      return null;
    }
  })
  .define<unknown, DemoLabResolverApi['placeOrder']['result']>('placeOrder', async ({ context, payload }) => {
    const viewer = viewerOf(context);
    const decoded = decodeValue(z.object({ customer: z.string().min(1).max(120), triggers: z.array(z.string().max(120)).max(20), projectKey }), payload);
    if (viewer === null) return { ...failed(NOT_SIGNED_IN), run: null, issueKey: null };
    if (!decoded.ok) return { ...failed('Unreadable order.'), run: null, issueKey: null };
    try {
      const result = await placeOrder(await deps(), decoded.value, viewer);
      console.log(`demo lab placeOrder: ${result.message}`);
      return result;
    } catch (cause) {
      console.error('demo lab placeOrder failed', errorMessage(cause));
      return { ...failed('Reprobase hit an internal error.'), run: null, issueKey: null };
    }
  })
  .define<unknown, DemoLabResolverApi['shipFix']['result']>('shipFix', async ({ context, payload }) => {
    const decoded = decodeValue(z.object({ issueKey: z.string().min(3).max(40) }), payload);
    if (viewerOf(context) === null) return { ok: false, message: NOT_SIGNED_IN, store: null };
    if (!decoded.ok) return { ok: false, message: 'Unreadable issue key.', store: null };
    try {
      const result = await shipFix(await deps(), decoded.value.issueKey, 'page');
      console.log(`demo lab shipFix: ${result.message}`);
      return result;
    } catch (cause) {
      console.error('demo lab shipFix failed', errorMessage(cause));
      return { ok: false, message: 'Reprobase hit an internal error.', store: null };
    }
  })
  .define<unknown, DemoLabResolverApi['signInAs']['result']>('signInAs', async ({ context, payload }) => {
    const decoded = decodeValue(z.object({ engineer: z.string().min(1).max(40) }), payload);
    if (viewerOf(context) === null) return { ok: false, message: NOT_SIGNED_IN, store: null };
    if (!decoded.ok) return { ok: false, message: 'Unreadable engineer.', store: null };
    try {
      return await signInAs(await deps(), decoded.value.engineer);
    } catch (cause) {
      console.error('demo lab signInAs failed', errorMessage(cause));
      return { ok: false, message: 'Reprobase hit an internal error.', store: null };
    }
  })
  .define<unknown, DemoLabResolverApi['resetStore']['result']>('resetStore', async ({ context }) => {
    if (viewerOf(context) === null) return { ok: false, message: NOT_SIGNED_IN, store: null };
    try {
      return await resetStore(await deps());
    } catch (cause) {
      console.error('demo lab resetStore failed', errorMessage(cause));
      return { ok: false, message: 'Reprobase hit an internal error.', store: null };
    }
  });

export const demoLabResolver = resolver.getDefinitions();
