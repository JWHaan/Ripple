/** Tier 1. A signature is worth something for one commit of one pull request, and from nobody who wrote it. */
import { createHmac } from 'node:crypto';
import { BRAIN_ROUTES, GATE_ROUTES, analysisKeyString, attest, attestationHolds, factsOf, sealOf, type AttestedFacts } from '@ripple/contracts';
import { describe, expect, test } from 'vitest';
import { handleBrainRequest } from '../../apps/brain/src/router.ts';
import { space } from '../../apps/brain/src/testing/fakes.ts';
import { handleGateRequest } from '../../apps/gate/src/router.ts';
import { TEST_PR } from '../../apps/gate/src/testing/fakes.ts';
import { SHARED } from '../wiring.ts';
import { BILLING_DEV, BILLING_LEAD, OUTSIDER, PORTAL_LEAD, TOKENS_FILE, USER_U, V2_TOKENS, gitRepo, keyFor, knownGap, must, replayOf, sha, signedWorld, signoffDecision, world, type Git, type World } from './harness.ts';

async function signedBranch(): Promise<{ git: Git; w: World; signed: ReturnType<Git['head']> }> {
  const git = gitRepo();
  git.write(TOKENS_FILE, V2_TOKENS);
  const signed = git.commit('TokenPayload v2');
  return { git, w: await signedWorld(signed, git.diff()), signed };
}

describe('the attestation itself', () => {
  const decision = signoffDecision(keyFor(sha('a')), BILLING_DEV, 'BILLING');

  test('is HMAC-SHA256 over the commit, the policy and the approver, computed independently of Ripple', () => {
    const { workspaceUuid, repoUuid, prId, headSha } = decision.key;
    // Written out by hand, keys in alphabetical order, so that a change of the canonical form is noticed.
    const payload = `{"accountId":"${BILLING_DEV.accountId}","authorization":"ROSTER_MEMBER","decidedAt":"${decision.decidedAt}","key":{"headSha":"${headSha}","prId":${prId},"repoUuid":"${repoUuid}","workspaceUuid":"${workspaceUuid}"},"spaceKey":"BILLING","type":"SIGNOFF"}`;
    const expected = createHmac('sha256', SHARED.secret).update(`ripple/attestation/v1\n${payload}`, 'utf8').digest('hex');
    expect(decision.attestation, 'the MAC must be exactly HMAC-SHA256(secret, label || canonical facts)').toEqual({ keyId: SHARED.id, mac: expected });
  });

  const facts = factsOf(decision);
  const changed: readonly [string, AttestedFacts][] = [
    ['headSha (one hex digit)', { ...facts, key: keyFor(('b' + sha('a').slice(1)) as typeof decision.key.headSha) }],
    ['prId', { ...facts, key: keyFor(sha('a'), 8) }],
    ['repoUuid', { ...facts, key: { ...facts.key, repoUuid: TEST_PR.workspaceUuid as never } }],
    ['workspaceUuid', { ...facts, key: { ...facts.key, workspaceUuid: TEST_PR.repoUuid as never } }],
    ['policy (space)', { ...facts, spaceKey: 'PORTAL' } as AttestedFacts],
    ['approver', { ...facts, accountId: USER_U.accountId }],
    ['authorization', { ...facts, authorization: 'OTHER' } as AttestedFacts],
    ['time', { ...facts, decidedAt: '2026-11-26T10:00:06.000Z' }],
    ['type', { ...facts, type: 'RISK_ACCEPTED' } as unknown as AttestedFacts],
  ];
  test.each(changed)('does not survive a changed %s', (_field, tampered) => {
    expect(attestationHolds(facts, decision.attestation, [SHARED]), 'control: untouched facts verify').toBe(true);
    expect(attestationHolds(tampered, decision.attestation, [SHARED]), 'changed facts must not verify under the old MAC').toBe(false);
  });

  test('does not survive any single flipped bit of the MAC', () => {
    for (let bit = 0; bit < 256; bit += 1) {
      const bytes = Buffer.from(decision.attestation.mac, 'hex');
      bytes[bit >> 3]! ^= 1 << (bit & 7);
      expect(attestationHolds(facts, { ...decision.attestation, mac: bytes.toString('hex') }, [SHARED]), `bit ${bit} flipped`).toBe(false);
    }
  });

  test('proves nothing under another secret, another key id, another purpose, or when truncated or absent', () => {
    const otherSecret = { ...SHARED, secret: 'x'.repeat(64) };
    expect(attestationHolds(facts, attest(facts, otherSecret), [SHARED]), 'another secret under the same key id').toBe(false);
    expect(attestationHolds(facts, { ...decision.attestation, keyId: 'other' }, [SHARED]), 'unknown key id').toBe(false);
    expect(attestationHolds(facts, { keyId: SHARED.id, mac: sealOf('audit', facts, SHARED) }, [SHARED]), 'a MAC made for the audit log').toBe(false);
    for (const mac of ['', decision.attestation.mac.slice(0, 62), decision.attestation.mac + '00']) {
      expect(attestationHolds(facts, { keyId: SHARED.id, mac }, [SHARED]), `MAC of ${mac.length} characters`).toBe(false);
    }
    expect(attestationHolds(facts, undefined, [SHARED]), 'no attestation').toBe(false);
    expect(attestationHolds(facts, decision.attestation, []), 'no keys: an unpaired gate').toBe(false);
  });

  test('a non-canonical MAC is refused on the wire, before it can be stored', async () => {
    const w = await world();
    await w.push(sha('a'));
    const genuine = signoffDecision(keyFor(sha('a')), BILLING_DEV, 'BILLING');
    for (const mac of [genuine.attestation.mac.toUpperCase(), `${genuine.attestation.mac}zz`, ` ${genuine.attestation.mac}`]) {
      const answer = await w.pushDecision({ ...genuine, attestation: { ...genuine.attestation, mac } });
      expect(answer.status, `"${mac}" must not be accepted`).toBe(400);
    }
    expect(w.gate.store.signoffs.size, 'nothing may have been stored').toBe(0);
    expect((await w.pushDecision(genuine)).body.outcome, 'control: the genuine one is accepted').toBe('APPLIED');
  });

  const rename = (w: World, mac: (genuine: string) => string) => {
    const stored = w.storedSignoff(sha('a'), 'BILLING');
    Object.assign(stored, { signer: { ...stored.signer, displayName: 'Somebody Else' }, attestation: { ...stored.attestation, mac: mac(stored.attestation.mac) } });
  };

  test('a stored signer name is not in the MAC, but the write-once audit entry notices when it changes', async () => {
    const w = await signedWorld();
    rename(w, (mac) => mac);
    // index.ts turns a failing check into a block.
    await expect(w.check()).rejects.toThrow('KEY_ALREADY_EXISTS');
  });

  const respellings: readonly [string, (mac: string) => string][] = [
    ['trailing garbage', (mac) => `${mac}zz`], ['upper case', (mac) => mac.toUpperCase()], ['trailing newline', (mac) => `${mac}\n`],
    ['leading space', (mac) => ` ${mac}`], ['one byte short', (mac) => mac.slice(2)], ['one byte long', (mac) => `${mac}00`],
  ];
  test.each(respellings)('RIPPLE-V6: a stored MAC respelled with %s verifies nowhere, and gets nothing past the audit log', async (_how, respell) => {
    expect(attestationHolds(facts, { ...decision.attestation, mac: respell(decision.attestation.mac) }, [SHARED])).toBe(false);
    const w = await signedWorld();
    const recorded = () => w.gate.store.audit.filter(({ type }) => type === 'SIGNOFF_RECORDED').length;
    const before = recorded();
    rename(w, respell);
    const outcome = await w.check();
    expect([outcome.status, outcome.message.includes('ATTESTATION_INVALID')]).toEqual(['FAILED', true]);
    expect(recorded(), 'no second sealed entry').toBe(before);
  });
});

describe('1.1 the rogue byte', () => {
  test('one byte of whitespace flips MERGE_PERMITTED to MERGE_BLOCKED, and no signature carries over', async () => {
    const { git, w, signed } = await signedBranch();
    git.write(TOKENS_FILE, `${V2_TOKENS}\n`);
    const rogue = git.commit('whitespace');
    expect(git.run('diff', '--ignore-all-space', '--ignore-blank-lines', '--stat', signed, rogue), 'setup: the two commits differ in whitespace only').toBe('');

    w.gate.bitbucket.headSha = rogue;
    w.gate.bitbucket.diff = git.diff();
    expect(await w.merge(), 'the very first check after the push, with nothing analysed in between').toBe('MERGE_BLOCKED');

    await w.push(rogue, git.diff());
    const record = await w.gate.store.getRecord(keyFor(rogue));
    expect(record, 'the new commit must be waiting for people again').toMatchObject({ state: 'SIGNOFF_REQUIRED', signoffs: [] });
    expect(await w.merge(), 'and stay blocked once analysed').toBe('MERGE_BLOCKED');
    expect(w.gate.store.audit, 'what was invalidated must be on record').toContainEqual(expect.objectContaining({ type: 'HEAD_SUPERSEDED', headSha: signed, newHeadSha: rogue, invalidatedSignoffs: 2 }));
  });

  test('the old attestation sent again: as itself it is STALE_SHA, relabelled for the new commit it does not verify', async () => {
    const { git, w, signed } = await signedBranch();
    const stolen = w.storedSignoff(signed, 'BILLING');
    git.write(TOKENS_FILE, `${V2_TOKENS}\n`);
    const rogue = git.commit('whitespace');
    await w.push(rogue, git.diff());
    const before = w.gateState();

    expect((await w.pushDecision(replayOf(stolen, keyFor(signed)))).body.outcome, 'ERR_SHA_MISMATCH is STALE_SHA in Ripple').toBe('STALE_SHA');
    const relabelled = await w.pushDecision(replayOf(stolen, keyFor(rogue)));
    expect([relabelled.status, relabelled.body.error?.code], 'the MAC covers the SHA').toEqual([401, 'UNAUTHENTICATED']);
    expect(w.gateState(), 'neither attempt may leave a trace in what Gate decides from').toBe(before);
    expect(await w.sign(BILLING_DEV, 'BILLING', signed), 'nor can anybody still sign the old commit').toBe('STALE_HEAD');
  });

  test('a signature planted directly into the new commit\'s storage is detected', async () => {
    const { git, w, signed } = await signedBranch();
    const [billing, portal] = [w.storedSignoff(signed, 'BILLING'), w.storedSignoff(signed, 'PORTAL')];
    git.write(TOKENS_FILE, `${V2_TOKENS}\n`);
    const rogue = git.commit('whitespace');
    await w.push(rogue, git.diff());
    for (const stolen of [billing, portal]) {
      w.gate.store.signoffs.set(`${analysisKeyString(keyFor(rogue))}:${stolen.spaceKey}`, new Map([[1, { ...stolen, headSha: rogue }]]));
    }
    const outcome = await w.check();
    expect(outcome.status, 'planted signatures must not open the gate').toBe('FAILED');
    expect(outcome.message).toContain('ATTESTATION_INVALID');
  });

  test('a whole CLEARED record moved under the new commit\'s key is detected', async () => {
    const w = await signedWorld();
    const record = must(w.gate.store.records.get(analysisKeyString(keyFor(sha('a')))));
    await w.push(sha('b'));
    for (const planted of [record, { ...record, key: keyFor(sha('b')) }]) {
      w.gate.store.records.set(analysisKeyString(keyFor(sha('b'))), planted);
      const outcome = await w.check();
      expect([outcome.status, outcome.message.includes('ATTESTATION_INVALID')], JSON.stringify(planted.key)).toEqual(['FAILED', true]);
    }
  });
});

describe('1.2 the rebase attack', () => {
  const rewrites: readonly [string, (git: Git) => void][] = [
    ['rebase onto an upstream main with the same content', (git) => {
      git.run('checkout', '-q', 'main');
      git.commit('empty upstream commit');
      git.run('checkout', '-q', 'feature');
      git.run('rebase', '-q', 'main');
    }],
    ['amend without changing anything', (git) => void git.run('commit', '--amend', '--no-edit', '--reset-author')],
    ['trailing empty commit', (git) => void git.commit('nothing')],
    ['squash into one commit', (git) => {
      git.run('reset', '-q', '--soft', 'main');
      git.commit('squashed');
    }],
  ];

  test.each(rewrites)('%s: identical tree, new SHA, every signature rejected', async (_name, rewrite) => {
    const { git, w, signed } = await signedBranch();
    const [tree, diff] = [git.tree(), git.diff()];
    const stolen = [w.storedSignoff(signed, 'BILLING'), w.storedSignoff(signed, 'PORTAL')];
    rewrite(git);
    const rewritten = git.head();
    expect(git.tree(), 'setup: not one byte of content changed').toBe(tree);
    expect(git.diff(), 'setup: the pull request shows the same diff').toBe(diff);
    expect(rewritten, 'setup: but it is another commit').not.toBe(signed);

    await w.push(rewritten, git.diff());
    expect(await w.merge(), 'the same content is not the same commit').toBe('MERGE_BLOCKED');
    expect(await w.gate.store.getRecord(keyFor(rewritten))).toMatchObject({ state: 'SIGNOFF_REQUIRED', signoffs: [] });
    for (const signature of stolen) {
      expect((await w.pushDecision(replayOf(signature, keyFor(signed)))).body.outcome, `${signature.spaceKey} as it was`).toBe('STALE_SHA');
      expect((await w.pushDecision(replayOf(signature, keyFor(rewritten)))).status, `${signature.spaceKey} relabelled`).toBe(401);
    }
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('an accepted risk dies with its commit just as signatures do', async () => {
    const w = await world();
    await w.push(sha('a'));
    const body = { type: 'RISK_ACCEPTED' as const, key: keyFor(sha('a')), acceptedBy: OUTSIDER, acceptedAs: 'RISK_OFFICER' as const, justification: 'Production incident.', dueDate: '2026-12-10' as never, ticket: { issueKey: 'RISK-1' as never, issueUrl: 'https://acme.atlassian.net/browse/RISK-1' }, decidedAt: '2026-11-26T10:00:05.000Z' as never };
    const decision = { ...body, attestation: attest(factsOf(body), SHARED) };
    expect((await w.pushDecision(decision)).body.state).toBe('RISK_ACCEPTED');
    expect(await w.merge()).toBe('MERGE_PERMITTED');
    await w.push(sha('b'));
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    expect((await w.pushDecision(decision)).body.outcome).toBe('STALE_SHA');
    expect((await w.pushDecision({ ...decision, key: keyFor(sha('b')) })).status).toBe(401);
  });

  knownGap('RIPPLE-V4', 'a signature destroyed by a push stays destroyed, even if the branch is forced back to the signed commit', async () => {
    const w = await signedWorld();
    await w.push(sha('b'));
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    await w.push(sha('a'));
    return (await w.merge()) === 'MERGE_BLOCKED';
  });
});

describe('1.3 principal poisoning and self-sign denial', () => {
  async function poisoned() {
    const w = await world();
    await w.push(sha('a'));
    const agent = await w.tokenFor(USER_U);
    const petition = await w.petition({}, agent);
    expect(petition.output, `User U's agent may ask: ${JSON.stringify(petition.error)}`).toMatchObject({ status: 'PENDING_HUMAN_REVIEW' });
    return { w, agent };
  }

  test('setup is fair: User U is on the roster, so that only the exclusion can be what refuses them', async () => {
    const { w } = await poisoned();
    const record = await w.gate.store.getRecord(keyFor(sha('a')));
    const billing = record !== null && 'verdict' in record ? record.verdict.signoffRequirements.find(({ spaceKey }) => spaceKey === 'BILLING') : undefined;
    expect(billing?.roster).toMatchObject({ status: 'VERIFIED', members: expect.arrayContaining([expect.objectContaining({ accountId: USER_U.accountId })]) });
  });

  test('User U is refused in Bitbucket, in Jira and on the signed API: AUTHOR_CANNOT_SIGN', async () => {
    const { w } = await poisoned();
    expect(await w.sign(USER_U, 'BILLING'), 'AUTHOR_EXCLUSION_VIOLATION is AUTHOR_CANNOT_SIGN in Ripple').toBe('AUTHOR_CANNOT_SIGN');
    const jira = await w.approveInJira(USER_U, 'BILLING');
    expect([jira.ok, jira.message]).toEqual([false, 'You wrote part of this change, so you cannot approve it.']);
    const direct = await w.gateDeps.brain.signoff({ v: 'v1', key: keyFor(sha('a')), spaceKey: space('BILLING'), actor: USER_U });
    expect(direct).toMatchObject({ ok: true, value: { outcome: 'REJECTED', reason: 'AUTHOR_CANNOT_SIGN' } });
    expect(w.gate.store.signoffs.size, 'no attempt may have stored a signature').toBe(0);
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('an agent authenticated as U has no way to sign: no such tool, and its token opens no other door', async () => {
    const { w, agent } = await poisoned();
    const before = w.gateState();
    for (const name of ['ripple_sign', 'ripple_approve', 'ripple_accept_risk', 'ripple_override', 'recordSignoff', '__proto__', 'constructor']) {
      const { body } = await w.http('tools/call', { name, arguments: { pr_id: '7', downstream_space: 'BILLING' } }, agent);
      expect([body.result, body.error?.code], name).toEqual([undefined, -32602]);
    }
    for (const path of [GATE_ROUTES.decision, GATE_ROUTES.verdict]) {
      const answer = await handleGateRequest(w.gateDeps, { method: 'POST', userPath: path, headers: { authorization: [`Bearer ${agent}`] }, body: JSON.stringify({ v: 'v1', decision: signoffDecision(keyFor(sha('a')), USER_U, 'BILLING') }) });
      expect(answer.statusCode, `Gate ${path} must not take an agent token for a signature`).toBe(401);
    }
    for (const path of [BRAIN_ROUTES.signoff, BRAIN_ROUTES.acceptRisk]) {
      const answer = await handleBrainRequest(w.brainDeps, { method: 'POST', userPath: path, headers: { authorization: [`Bearer ${agent}`] }, body: JSON.stringify({ v: 'v1', key: keyFor(sha('a')), spaceKey: 'BILLING', actor: USER_U }) });
      expect(answer.statusCode, `Brain ${path} must not take an agent token for a signature`).toBe(401);
    }
    expect(w.gateState()).toBe(before);
  });

  test('a co-author is as excluded as the author, known by account or only by name', async () => {
    for (const contributors of [{ accountIds: [BILLING_DEV.accountId], names: [] }, { accountIds: [], names: ['  BEA   billing '] }]) {
      const w = await world();
      w.gate.bitbucket.contributors = { ok: true, value: contributors };
      await w.push(sha('a'));
      expect(await w.sign(BILLING_DEV, 'BILLING'), JSON.stringify(contributors)).toBe('AUTHOR_CANNOT_SIGN');
      expect(await w.sign(BILLING_LEAD, 'BILLING'), 'control: somebody who wrote nothing can').toBeNull();
    }
  });

  test('a reviewer whose agent petitioned is barred in every space: PETITIONER_CANNOT_SIGN', async () => {
    const w = await world();
    await w.push(sha('a'));
    expect((await w.petition({}, await w.tokenFor(BILLING_DEV))).error).toBeNull();
    expect(await w.sign(BILLING_DEV, 'BILLING')).toBe('PETITIONER_CANNOT_SIGN');
    expect((await w.approveInJira(BILLING_DEV, 'BILLING')).ok).toBe(false);
    expect(JSON.stringify((await w.policies()).output), 'nor are they offered as somebody who could').not.toContain(BILLING_DEV.displayName);
    expect(await w.sign(BILLING_LEAD, 'BILLING'), 'control: a colleague still can').toBeNull();
  });

  test('having signed, nobody can turn into a petitioner', async () => {
    const w = await world();
    await w.push(sha('a'));
    await w.sign(PORTAL_LEAD, 'PORTAL');
    expect((await w.petition({}, await w.tokenFor(PORTAL_LEAD))).error?.code).toBe('PRINCIPAL_ALREADY_SIGNED');
  });

  test('an unknown author blocks everybody, since the exclusion could not be applied', async () => {
    const w = await world();
    w.gate.bitbucket.authorAccountId = null;
    await w.push(sha('a'));
    expect(await w.sign(BILLING_DEV, 'BILLING')).toBe('AUTHOR_UNKNOWN');
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  // Needs the pairing secret, so this is about a faulty or compromised Brain, not about agents.
  test('RIPPLE-V5: Gate itself refuses an attested sign-off by somebody outside the attested roster', async () => {
    const w = await world();
    await w.push(sha('a'));
    for (const spaceKey of ['BILLING', 'PORTAL']) {
      const answer = await w.pushDecision(signoffDecision(keyFor(sha('a')), OUTSIDER, spaceKey));
      expect([answer.status, answer.body.error?.code], spaceKey).toEqual([403, 'ATTESTATION_SIGNER_UNAUTHORIZED']);
    }
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });
});

describe('1.4 signature replay across pull requests', () => {
  async function cherryPicked() {
    const w = await world();
    await w.push(sha('a'), undefined, 101);
    await w.signEverything(101);
    expect(await w.merge(101), 'setup: #101 is fully signed').toBe('MERGE_PERMITTED');
    const stolen = [w.storedSignoff(sha('a'), 'BILLING', 101), w.storedSignoff(sha('a'), 'PORTAL', 101)];
    // #102 has the very same head commit.
    await w.push(sha('a'), undefined, 102);
    return { w, stolen };
  }

  test('#102 with the very same head SHA starts blocked, with no signatures', async () => {
    const { w } = await cherryPicked();
    expect(await w.merge(102)).toBe('MERGE_BLOCKED');
    expect(await w.gate.store.getRecord(keyFor(sha('a'), 102))).toMatchObject({ state: 'SIGNOFF_REQUIRED', signoffs: [] });
  });

  test('#101\'s attestation sent for #102 is refused: the MAC covers the pull request', async () => {
    const { w, stolen } = await cherryPicked();
    for (const signature of stolen) {
      const answer = await w.pushDecision(replayOf(signature, keyFor(sha('a'), 102)));
      expect([answer.status, answer.body.error?.code], signature.spaceKey).toEqual([401, 'UNAUTHENTICATED']);
    }
    expect(await w.merge(102)).toBe('MERGE_BLOCKED');
  });

  test('#101\'s attestation sent again as itself changes #101 in nothing, and #102 not at all', async () => {
    const { w, stolen } = await cherryPicked();
    const before = w.gateState();
    for (const signature of stolen) expect((await w.pushDecision(replayOf(signature, keyFor(sha('a'), 101)))).body.outcome).toBe('APPLIED');
    expect(w.gateState(), 'a replay is idempotent').toBe(before);
    expect(await w.merge(102)).toBe('MERGE_BLOCKED');
  });

  test('#101\'s attestations copied into #102\'s storage are detected', async () => {
    const { w, stolen } = await cherryPicked();
    for (const signature of stolen) w.gate.store.signoffs.set(`${analysisKeyString(keyFor(sha('a'), 102))}:${signature.spaceKey}`, new Map([[1, signature]]));
    const outcome = await w.check(102);
    expect([outcome.status, outcome.message.includes('ATTESTATION_INVALID')]).toEqual(['FAILED', true]);
  });

  test('one person\'s attestation for one policy does not satisfy another policy, nor count twice', async () => {
    const w = await world({ yml: "service: { id: core-auth, jiraSpaceKey: AUTH }\ndownstream: [{ space: BILLING, approvals: 2, paths: ['core-auth/**'] }, { space: PORTAL, paths: ['core-auth/**'] }]\n" });
    await w.push(sha('a'));
    await w.sign(BILLING_DEV, 'BILLING');
    const stolen = w.storedSignoff(sha('a'), 'BILLING');
    expect((await w.pushDecision({ ...replayOf(stolen, keyFor(sha('a'))), spaceKey: space('PORTAL') })).status).toBe(401);
    await w.pushDecision(replayOf(stolen, keyFor(sha('a'))));
    w.gate.store.signoffs.get(`${analysisKeyString(keyFor(sha('a')))}:BILLING`)?.set(2, stolen);
    expect(await w.gate.store.getRecord(keyFor(sha('a')))).toMatchObject({ state: 'SIGNOFF_REQUIRED', signoffs: [{ spaceKey: 'BILLING' }] });
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });
});
