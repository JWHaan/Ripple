import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUGS } from './faults.ts';
import { REMOVED, looksPersonal, redactData } from './redact.ts';
import { rng, int } from './rng.ts';
import { runSession } from './session.ts';
import { generatePopulation } from '@ripple/demo-saas';
import { storeCustomer } from './runner.ts';
import { FAULT_IDS, type FaultId } from './types.ts';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const CARD = /\b(?:\d[ -]?){12,18}\d\b/;
const TENANTS = generatePopulation().map(storeCustomer);
const NAMES = ['Ana Souza', 'Wei Lin', 'Priya Nair', 'Tom Becker', 'Aiko Mori', 'Sam Okafor', 'Lena Novak', 'Omar Haddad'];

test('leak test: no recording, for any customer, mix or seed, carries personal data or the company name', () => {
  const mixes: FaultId[][] = [[], [...FAULT_IDS], ...BUGS.map((b) => [...b.faults])];
  for (const tenant of TENANTS) {
    for (const faults of mixes) {
      for (const seed of [1, 4127, tenant.seats * 31]) {
        const json = JSON.stringify(runSession({ tenant, faults, seed, build: 'buggy' }));
        assert.doesNotMatch(json, EMAIL, tenant.id);
        assert.doesNotMatch(json, IPV4, tenant.id);
        assert.doesNotMatch(json, CARD, tenant.id);
        for (const name of NAMES) assert.ok(!json.includes(name), `${name} leaked`);
        assert.ok(!json.includes(tenant.name), `${tenant.name} leaked`);
      }
    }
  }
});

test('every recording strips the same four personal fields: ip, email, name, card number', () => {
  const rec = runSession({ tenant: TENANTS[3] ?? (TENANTS[0] as (typeof TENANTS)[number]), faults: [], seed: 8, build: 'buggy' });
  assert.equal(rec.redaction.fieldsRemoved, 4);
  const removed = rec.events.flatMap((e) => Object.entries(e.data).filter(([, v]) => v === REMOVED).map(([k]) => k));
  assert.deepEqual(removed.sort(), ['card_number', 'email', 'ip', 'name']);
});

test('property: personal values are removed whatever field they hide in, and ordinary values survive', () => {
  const r = rng(99);
  for (let i = 0; i < 2_000; i++) {
    const user = `u${int(r, 0, 99_999)}`;
    const secrets = [`${user}@corp${int(r, 0, 9)}.example.org`, `10.${int(r, 0, 255)}.${int(r, 0, 255)}.${int(r, 1, 254)}`, `4111 1111 1111 ${String(int(r, 0, 9999)).padStart(4, '0')}`, `fe80::${int(r, 1, 0xffff).toString(16)}:1`];
    const secret = secrets[i % secrets.length] ?? '';
    const field = ['note', 'value', 'q', 'referrer'][int(r, 0, 3)] ?? 'note';
    const { data, removed } = redactData({ [field]: `see ${secret} please`, page: '/pay', pct: 40, ok: true });
    assert.equal(data[field], REMOVED, secret);
    assert.equal(removed, 1);
    assert.deepEqual([data['page'], data['pct'], data['ok']], ['/pay', 40, true]);
  }
});

test('coupon codes, invoice numbers, keys and amounts are not mistaken for personal data', () => {
  for (const v of ['WINTER25', 'FALL24', 'INV-20931', 'k2', 'inv-INV-20931', '/coupons/validate', 'Chrome 131', '323568000']) assert.equal(looksPersonal(v), false, v);
});
