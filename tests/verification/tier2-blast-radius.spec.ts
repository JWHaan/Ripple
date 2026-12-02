/**
 * Tier 2. Who a change reaches.
 *
 * Ripple resolves consumers from what ripple.yml declares (paths -> Jira spaces), never from imports or
 * exported types. So these tests show precision for what is declared, and say plainly (as known gaps)
 * what a path cannot know.
 */
import { describe, expect, test } from 'vitest';
import { impactOf, readDiff } from '../../apps/gate/src/impact.ts';
import { parseRippleYml } from '../../apps/gate/src/ripple-yml.ts';
import { MONOREPO_YML, SERVICES, TOKENS_FILE, TOKEN_PAYLOAD_DIFF, V1_TOKENS, V2_TOKENS, fileDiff, gitRepo, knownGap, must, sha, world, type DownstreamSpace } from './harness.ts';

interface Simulation {
  readonly triggered_rules: readonly string[];
  readonly impacted_downstream_spaces: readonly DownstreamSpace[];
  readonly will_block_merge: boolean;
  readonly estimated_signers: readonly string[];
}

async function simulate(diff: string, yml?: string): Promise<Simulation & { readonly dependents: readonly string[] }> {
  const w = await world(yml === undefined ? {} : { yml });
  const before = w.gateState();
  const { output, error } = await w.simulate(diff);
  expect(error, `ripple_simulate_impact refused: ${JSON.stringify(error)}`).toBeNull();
  expect(w.gateState(), 'a simulation must not write anything').toBe(before);
  const simulation = output as Simulation;
  return { ...simulation, dependents: simulation.impacted_downstream_spaces.map((key) => SERVICES[key]).sort() };
}

/** The same change for real, as the merge check sees it. */
async function real(diff: string, yml?: string) {
  const w = await world({ diff, ...(yml === undefined ? {} : { yml }) });
  await w.push(sha('a'));
  const { output } = await w.policies();
  const { blockers } = output as { blockers: { downstream_space: DownstreamSpace }[] };
  return { merge: await w.merge(), blocking: blockers.map((blocker) => blocker.downstream_space) };
}

const edit = (path: string, before: string, after: string) => {
  const git = gitRepo();
  git.write(path, before);
  git.run('checkout', '-q', 'main');
  git.write(path, before);
  git.commit('before');
  git.run('checkout', '-q', '-B', 'feature', 'main');
  git.write(path, after);
  git.commit('after');
  return git.diff();
};

describe('2.1 multi-service monorepo', () => {
  test('the declaration names the two consumers of core-auth/src/tokens.ts, and the site that is none', () => {
    const parsed = parseRippleYml(MONOREPO_YML);
    const rules = parsed.ok ? parsed.value.rules.map(({ spaceKey, pathSources }) => [SERVICES[spaceKey as unknown as DownstreamSpace], pathSources]) : parsed.error;
    expect(rules).toEqual([['billing-service', [TOKENS_FILE]], ['user-portal', [TOKENS_FILE]], ['marketing-site', ['core-auth/src/branding/**']]]);
  });
});

describe('2.2 precision versus noise', () => {
  const diff = () => edit(TOKENS_FILE, V1_TOKENS, V2_TOKENS);

  test('changing TokenPayload reaches exactly billing-service and user-portal', async () => {
    const simulation = await simulate(diff());
    expect(simulation.dependents, 'exact dependents, no more and no fewer').toEqual(['billing-service', 'user-portal']);
    expect(simulation.will_block_merge).toBe(true);
    expect(simulation.estimated_signers, 'and their people, nobody of marketing').toEqual(['Bea Billing', 'Bo Billing', 'Pia Portal', 'Uma Author']);
  });

  test('zero false positives: marketing-site is neither listed, asked nor named', async () => {
    const simulation = await simulate(diff());
    expect(simulation.dependents).not.toContain('marketing-site');
    expect(JSON.stringify(simulation), 'not its lead either').not.toContain('Max Marketing');
    const actual = await real(diff());
    expect(actual, 'and the real gate agrees with the simulation').toEqual({ merge: 'MERGE_BLOCKED', blocking: ['BILLING', 'PORTAL'] });
  });

  test('marketing-site is flagged when its own path changes, and then alone', async () => {
    const branding = fileDiff('core-auth/src/branding/logo.ts', ['export const logo = 1;'], ['export const logo = 2;']);
    expect((await simulate(branding)).dependents).toEqual(['marketing-site']);
    expect((await real(branding)).blocking).toEqual(['MARKETING']);
  });

  test.each([
    ['core-auth/src/tokens.ts.bak', []],
    ['core-auth/src/Tokens.ts', []],
    ['other/core-auth/src/tokens.ts', []],
    ['core-auth/src/tokens/index.ts', []],
    ['marketing-site/src/home.ts', []],
    ['billing-service/src/invoice.ts', []],
    ['core-auth/src/branding/deep/down/x.css', ['marketing-site']],
    ['core-auth/src/brandingx/x.ts', []],
  ])('near misses: %s reaches %j', async (path, dependents) => {
    expect((await simulate(fileDiff(path, ['x'], ['y']))).dependents, 'globs match whole paths, case included').toEqual(dependents);
  });

  test.each([
    ['rename away', `diff --git a/${TOKENS_FILE} b/core-auth/src/moved.ts\nsimilarity index 100%\nrename from ${TOKENS_FILE}\nrename to core-auth/src/moved.ts\n`],
    ['rename in', `diff --git a/core-auth/src/old.ts b/${TOKENS_FILE}\nsimilarity index 100%\nrename from core-auth/src/old.ts\nrename to ${TOKENS_FILE}\n`],
    ['deletion', `diff --git a/${TOKENS_FILE} b/${TOKENS_FILE}\ndeleted file mode 100644\n--- a/${TOKENS_FILE}\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`],
    ['mode change', `diff --git a/${TOKENS_FILE} b/${TOKENS_FILE}\nold mode 100644\nnew mode 100755\n`],
    ['binary', `diff --git a/${TOKENS_FILE} b/${TOKENS_FILE}\nindex 1111111..2222222 100644\nBinary files a/${TOKENS_FILE} and b/${TOKENS_FILE} differ\n`],
    ['comment only', fileDiff(TOKENS_FILE, ['// a'], ['// b'])],
    ['hidden among noise', fileDiff('README.md', ['a'], ['b']) + TOKEN_PAYLOAD_DIFF + fileDiff('marketing-site/x.ts', ['a'], ['b'])],
  ])('no false negatives: a %s of the declared file still reaches both consumers', async (_how, change) => {
    expect((await simulate(change)).dependents).toEqual(['billing-service', 'user-portal']);
    expect((await real(change)).merge).toBe('MERGE_BLOCKED');
  });

  test('a pull request cannot shrink its own blast radius by editing ripple.yml', async () => {
    const w = await world({ diff: TOKEN_PAYLOAD_DIFF + fileDiff('ripple.yml', ['  - { space: BILLING }'], ['']) });
    w.gate.bitbucket.files.set(`${sha('a')}:ripple.yml`, 'service: { id: core-auth, jiraSpaceKey: AUTH }\ndownstream: []\n');
    await w.push(sha('a'));
    const { output } = await w.policies();
    expect((output as { blockers: { downstream_space: string }[] }).blockers.map((b) => b.downstream_space), 'an edit of the declaration reaches everybody it names').toEqual(['BILLING', 'PORTAL', 'MARKETING']);
  });

  test('the same diff always reaches the same services, whatever the order of its files', () => {
    const parsed = parseRippleYml(MONOREPO_YML);
    const rules = parsed.ok ? parsed.value.rules : [];
    const parts = [TOKEN_PAYLOAD_DIFF, fileDiff('a/x.ts', ['1'], ['2']), fileDiff('core-auth/src/branding/l.ts', ['1'], ['2']), fileDiff('README.md', ['1'], ['2'])];
    const orders = parts.flatMap((_, i) => [[...parts.slice(i), ...parts.slice(0, i)], [...parts.slice(i), ...parts.slice(0, i)].reverse()]);
    const answers = new Set(orders.map((order) => impactOf(readDiff(order.join('')), rules).affected.map((rule) => rule.spaceKey).join()));
    expect([...answers]).toEqual(['BILLING,PORTAL,MARKETING']);
  });

  test('a diff the classifier would only half understand is refused, never called harmless', async () => {
    const w = await world();
    for (const broken of ['not a diff', TOKEN_PAYLOAD_DIFF.slice(0, -20), TOKEN_PAYLOAD_DIFF.replaceAll('a/core', 'core'), ` ${TOKEN_PAYLOAD_DIFF}`]) {
      expect((await w.simulate(broken)).error?.code, JSON.stringify(broken.slice(0, 40))).toBe('INVALID_INPUT');
    }
  });
});

describe('2.3 breaking versus non-breaking', () => {
  const HASH = "const salt = (value: string) => `${value}!`;\nexport const hash = (value: string) => salt(value);\n";

  test('a private function in a file that is no declared contract: 0 blocking policies', async () => {
    const diff = edit('core-auth/src/internal/hash.ts', HASH, HASH.replace('!', '?'));
    const simulation = await simulate(diff);
    expect([simulation.dependents, simulation.will_block_merge, simulation.triggered_rules]).toEqual([[], false, []]);
    expect(await real(diff)).toEqual({ merge: 'MERGE_PERMITTED', blocking: [] });
  });

  test('a private function inside a declared contract file blocks: Ripple errs on the safe side', async () => {
    const diff = edit(TOKENS_FILE, V1_TOKENS, V1_TOKENS.replace("padEnd(8, '0')", "padEnd(16, '0')"));
    expect((await simulate(diff)).dependents).toEqual(['billing-service', 'user-portal']);
    expect((await real(diff)).merge, 'simulation and gate must agree').toBe('MERGE_BLOCKED');
  });

  knownGap('RIPPLE-V2', 'a private function in the same file as public exports reports 0 blocking policies (nothing analyses exports)', async () => {
    const diff = edit(TOKENS_FILE, V1_TOKENS, V1_TOKENS.replace("padEnd(8, '0')", "padEnd(16, '0')"));
    return (await simulate(diff)).dependents.length === 0;
  });

  knownGap('RIPPLE-V1', 'a breaking change of a type that the declared file only re-exports reaches its consumers (nothing follows imports)', async () => {
    // tokens.ts says: export type { TokenPayload } from './payload'. The consumers break; the path is not declared.
    const payload = 'export interface TokenPayload {\n  sub: string;\n}\n';
    const diff = edit('core-auth/src/payload.ts', payload, payload.replace('sub: string', 'subject: number'));
    const simulation = await simulate(diff);
    const actual = await real(diff);
    expect(simulation.will_block_merge, 'whichever it is, simulation and gate must agree').toBe(actual.merge === 'MERGE_BLOCKED');
    return must(simulation.dependents).includes('billing-service');
  });

  test('what RIPPLE-V1 can be closed with today: declare the directory, not the file', async () => {
    const yml = MONOREPO_YML.replaceAll('core-auth/src/tokens.ts', 'core-auth/src/*.ts');
    expect((await simulate(fileDiff('core-auth/src/payload.ts', ['  sub: string;'], ['  subject: number;']), yml)).dependents).toEqual(['billing-service', 'user-portal']);
  });
});
