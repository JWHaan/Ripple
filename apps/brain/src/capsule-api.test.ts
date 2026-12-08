import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Capsule } from '@ripple/capsule';
import { parseAccountId } from '@ripple/contracts';
import { handleCapsuleApi, type CapsuleApiPorts } from './capsule-api.ts';
import type { CapsuleCaller, CapsuleScope } from './capsule-tokens.ts';

const ISSUER = (() => {
  const id = parseAccountId('712020:admin');
  assert.ok(id !== null);
  return id;
})();

const ID = 'cap_0123456789abcdef';
const TOKEN = 'rpb_aaaaaaaaaaaaaaaa_secret';
// Only identity matters to the handler: it hands the stored capsule over as it is.
const CAPSULE = { id: ID, issueKey: 'SUP-1' } as unknown as Capsule;

interface Fake {
  readonly ports: CapsuleApiPorts;
  readonly logs: string[];
  readonly bearers: string[];
  readonly looked: string[];
  scopes: readonly CapsuleScope[];
  allowed: boolean;
}

function fake(): Fake {
  const f: Fake = {
    logs: [],
    bearers: [],
    looked: [],
    scopes: ['read'],
    allowed: true,
    ports: {
      authenticate: async (bearer) => {
        f.bearers.push(bearer);
        const caller: CapsuleCaller = { tokenId: 'aaaaaaaaaaaaaaaa', label: 'pipelines', issuedBy: ISSUER, scopes: f.scopes };
        return bearer === TOKEN ? caller : null;
      },
      allowCall: async () => f.allowed,
      findCapsule: async (id) => (f.looked.push(id), id === ID ? CAPSULE : null),
      log: (line) => f.logs.push(line),
    },
  };
  return f;
}

const get = (path: string, token: string | null = TOKEN, method = 'GET') => ({
  method,
  userPath: path,
  headers: token === null ? {} : { authorization: [`Bearer ${token}`] },
});

function body(response: { readonly body?: string }): { readonly v: number; readonly capsule?: unknown; readonly error?: { readonly code: string } } {
  return JSON.parse(response.body ?? '{}') as { v: number; capsule?: unknown; error?: { code: string } };
}

function header(response: { readonly headers?: Readonly<Record<string, readonly string[]>> }, name: string): string | undefined {
  return response.headers?.[name]?.[0];
}

test('a read token gets the capsule, uncached', async () => {
  const f = fake();
  const response = await handleCapsuleApi(f.ports, get(`/v1/capsules/${ID}`));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(body(response), { v: 1, capsule: CAPSULE });
  assert.equal(header(response, 'Cache-Control'), 'no-store');
  // A trailing slash is the same route.
  assert.equal((await handleCapsuleApi(f.ports, get(`/v1/capsules/${ID}/`))).statusCode, 200);
  // The log names the token and the capsule, nothing from inside it.
  assert.ok(f.logs.every((line) => !line.includes('SUP-1') && !line.includes('secret')));
});

test('no token, a wrong token, or a malformed header are the same 401, before anything else', async () => {
  const f = fake();
  for (const request of [get(`/v1/capsules/${ID}`, null), get(`/v1/capsules/${ID}`, 'rpb_bbbbbbbbbbbbbbbb_wrong'), { method: 'GET', userPath: `/v1/capsules/${ID}`, headers: { authorization: ['Basic abc'] } }, get('/nowhere', null)]) {
    const response = await handleCapsuleApi(f.ports, request);
    assert.equal(response.statusCode, 401);
    assert.equal(body(response).error?.code, 'UNAUTHORIZED');
    assert.equal(header(response, 'WWW-Authenticate'), 'Bearer realm="reprobase"');
    assert.equal(header(response, 'Cache-Control'), 'no-store');
  }
  assert.deepEqual(f.looked, []);
});

test('a token over its rate is told when to come back', async () => {
  const f = fake();
  f.allowed = false;
  const response = await handleCapsuleApi(f.ports, get(`/v1/capsules/${ID}`));
  assert.equal(response.statusCode, 429);
  assert.equal(header(response, 'Retry-After'), '60');
  assert.deepEqual(f.looked, []);
});

test('unknown routes, other methods and missing capsules', async () => {
  const f = fake();
  for (const path of ['/v1/capsules', '/v1/capsules/cap_123', '/v1/capsules/CAP_0123456789ABCDEF', `/v2/capsules/${ID}`, `/v1/capsules/${ID}/../x`]) {
    assert.equal((await handleCapsuleApi(f.ports, get(path))).statusCode, 404, path);
  }
  const post = await handleCapsuleApi(f.ports, get(`/v1/capsules/${ID}`, TOKEN, 'POST'));
  assert.equal(post.statusCode, 405);
  assert.equal(header(post, 'Allow'), 'GET');
  const missing = await handleCapsuleApi(f.ports, get('/v1/capsules/cap_ffffffffffffffff'));
  assert.equal(missing.statusCode, 404);
  assert.equal(body(missing).error?.code, 'NOT_FOUND');
  assert.deepEqual(f.looked, ['cap_ffffffffffffffff']);
});

test('a token without the read scope cannot read', async () => {
  const f = fake();
  f.scopes = ['rerun'];
  const response = await handleCapsuleApi(f.ports, get(`/v1/capsules/${ID}`));
  assert.equal(response.statusCode, 403);
  assert.deepEqual(f.looked, []);
});
