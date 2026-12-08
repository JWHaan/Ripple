/**
 * Adversarial fuzzing of the capsule package: hostile customer state exports, adversarial ddmin
 * predicates and hostile strings for redaction. Seeded, so a failure reproduces.
 */
import { REMOVED, ddmin, parseCustomerState, redactState, type CustomerState, type JsonValue } from '@ripple/capsule';
import { describe, expect, test } from 'vitest';

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = 'abcAZ09 _-.:/@+()\'"\\\n\t\u0000 é漢🙂<>{}[]';
function junkString(random: () => number, max = 40): string {
  return Array.from({ length: Math.floor(random() * max) }, () => ALPHABET[Math.floor(random() * ALPHABET.length)] ?? 'a').join('');
}
function junkValue(random: () => number, depth = 0): unknown {
  const pick = Math.floor(random() * (depth > 2 ? 6 : 9));
  switch (pick) {
    case 0: return junkString(random);
    case 1: return Math.floor(random() * 1e9) - 5e8;
    case 2: return [Number.NaN, Number.POSITIVE_INFINITY, -0, 1e308][Math.floor(random() * 4)];
    case 3: return random() < 0.5;
    case 4: return null;
    case 5: return undefined;
    case 6: return Array.from({ length: Math.floor(random() * 4) }, () => junkValue(random, depth + 1));
    case 7: return Object.fromEntries(Array.from({ length: Math.floor(random() * 4) }, () => [junkString(random, 8), junkValue(random, depth + 1)]));
    default: return { __proto__: { polluted: true }, constructor: junkString(random) };
  }
}

describe('parseCustomerState against hostile exports', () => {
  test('never throws, and accepts only what it can vouch for', () => {
    const random = seeded(11);
    for (let round = 0; round < 3000; round++) {
      const condition = { id: random() < 0.5 ? 'flag:x' : junkString(random, 20), kind: random() < 0.7 ? 'flag' : junkString(random, 8), value: junkValue(random), label: random() < 0.8 ? 'x' : junkValue(random), sensitivity: random() < 0.8 ? 'public' : junkValue(random) };
      const raw = random() < 0.1 ? junkValue(random) : { tenant: random() < 0.9 ? 't' : junkValue(random), plan: 'p', conditions: [condition, ...(random() < 0.2 ? [condition] : [])], records: random() < 0.9 ? {} : junkValue(random) };
      const decoded = parseCustomerState(raw);
      if (!decoded.ok) continue;
      const json = JSON.parse(JSON.stringify(decoded.value)) as CustomerState;
      expect(json, `round ${round}: a decoded state survives JSON unchanged`).toEqual(decoded.value);
      expect(new Set(decoded.value.conditions.map((c) => c.id)).size).toBe(decoded.value.conditions.length);
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe('ddmin against adversarial predicates', () => {
  test('a random, inconsistent predicate still yields a subset that was seen to fail, within budget', async () => {
    const random = seeded(23);
    for (let round = 0; round < 300; round++) {
      const items = Array.from({ length: 1 + Math.floor(random() * 50) }, (_, index) => index);
      const verdicts = new Map<string, boolean>();
      const fails = (subset: readonly number[]): boolean => {
        const key = subset.join(',');
        if (!verdicts.has(key)) verdicts.set(key, random() < 0.3);
        return verdicts.get(key) ?? false;
      };
      const maxProbes = 1 + Math.floor(random() * 80);
      const result = await ddmin(items, fails, { maxProbes });
      expect(result.probes).toBeLessThanOrEqual(maxProbes);
      const key = result.minimal.join(',');
      expect(key === items.join(',') || verdicts.get(key) === true, `round ${round}: returned a subset never seen to fail`).toBe(true);
    }
  });
});

describe('redaction against hostile strings', () => {
  test('no pii or secret string of six or more characters survives, whatever it contains', () => {
    const random = seeded(37);
    for (let round = 0; round < 1000; round++) {
      const pii = junkString(random, 60);
      const secret = junkString(random, 60);
      const nested: JsonValue = { inner: [pii, { deeper: pii }] };
      const state: CustomerState = {
        tenant: junkString(random, 20) || 't',
        plan: 'p',
        conditions: [
          { id: 'setting:contact' as CustomerState['conditions'][number]['id'], kind: 'setting', value: pii, label: `Contact ${pii}`, sensitivity: 'pii' },
          { id: 'setting:nested' as CustomerState['conditions'][number]['id'], kind: 'setting', value: nested, label: 'Nested', sensitivity: 'pii' },
          { id: 'integration:key' as CustomerState['conditions'][number]['id'], kind: 'integration', value: secret, label: 'Key set', sensitivity: 'secret' },
        ],
        records: { users: [{ id: 'u', name: pii, token: secret }] },
      };
      const { state: out } = redactState(state, { key: 'f'.repeat(64), recordFields: { users: { name: 'pii', token: 'secret' } } });
      const serialised = JSON.stringify(out);
      for (const original of [pii, secret]) {
        if (original.length < 6 || ['', 'none', 'off'].includes(original)) continue;
        expect(serialised.includes(JSON.stringify(original).slice(1, -1)), `round ${round}`).toBe(false);
      }
      const key = out.conditions.find((c) => c.id === 'integration:key')?.value;
      expect(key === REMOVED || ['', 'none', 'off'].includes(secret)).toBe(true);
    }
  });
});
