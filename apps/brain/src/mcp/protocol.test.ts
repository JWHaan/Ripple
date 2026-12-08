import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_TOOLS, AGENT_TOOL_NAMES, CAPSULE_TOOL_NAMES, err, ok, parseAccountId, type AgentToolName, type WebTriggerRequestShape, type WebTriggerResponseShape } from '@ripple/contracts';
import type { AgentPrincipal, ToolOutcome } from './ports.ts';
import { handleMcp, type McpPorts } from './protocol.ts';

// --- harness --------------------------------------------------------------------------------

const ID = '0123456789abcdef';
const SECRET = 'TopSecretTopSecretTopSecretTopSecretTopSecr';
const TOKEN = `rpl_${ID}_${SECRET}`;
/** Put into everything a client controls. It must come back nowhere. */
const MARKER = 'zqmarkerzq';

const ADMIN = parseAccountId('712020:admin');
assert.ok(ADMIN !== null);
const PRINCIPAL: AgentPrincipal = { kind: 'TOKEN', agent: 'CI', onBehalfOf: ADMIN, credential: 'token 1', repositories: ['acme/app'], maySeeSpace: async () => ok(true), mayAccess: async () => ok(true) };
const OUTPUT: ToolOutcome = ok({ head_commit_sha: 'a'.repeat(40), merge_status: 'BLOCKED', blockers: [] });

interface Run {
  /** Which runner was asked: Ripple's consent tools, or Reprobase's capsule tools. */
  readonly port: 'run' | 'runCapsule';
  readonly principal: AgentPrincipal;
  readonly name: AgentToolName;
  readonly args: unknown;
}

interface Harness {
  readonly ports: McpPorts;
  readonly bearers: string[];
  readonly counted: string[];
  readonly runs: Run[];
  readonly lines: string[];
  outcome: ToolOutcome;
  allowed: boolean;
  failing: 'authenticate' | 'allowCall' | 'run' | null;
  readonly send: (request: WebTriggerRequestShape) => Promise<WebTriggerResponseShape>;
}

/** `send` also checks what must hold for every answer there is. */
function harness(): Harness {
  const failIf = (port: Harness['failing']): void => {
    if (h.failing === port) throw new TypeError(`broke while handling ${TOKEN} and ${MARKER}`);
  };
  const h: Harness = {
    bearers: [],
    counted: [],
    runs: [],
    lines: [],
    outcome: OUTPUT,
    allowed: true,
    failing: null,
    ports: {
      authenticate: async (bearer) => {
        h.bearers.push(bearer);
        failIf('authenticate');
        return bearer === TOKEN ? ok({ principal: PRINCIPAL, tokenId: ID }) : err(null);
      },
      allowCall: async (tokenId) => {
        h.counted.push(tokenId);
        failIf('allowCall');
        return h.allowed;
      },
      run: async (principal, name, args) => {
        h.runs.push({ port: 'run', principal, name, args });
        failIf('run');
        return h.outcome;
      },
      runCapsule: async (principal, name, args) => {
        h.runs.push({ port: 'runCapsule', principal, name, args });
        failIf('run');
        return h.outcome;
      },
      log: (line) => void h.lines.push(line),
    },
    async send(request) {
      const response = await handleMcp(h.ports, request);
      assert.deepEqual(response.headers['Content-Type'], ['application/json']);
      assert.deepEqual(response.headers['Cache-Control'], ['no-store']);
      assert.equal(Object.keys(response.headers).some((name) => name.toLowerCase() === 'mcp-session-id'), false, 'no sessions');
      const visible = JSON.stringify([response, h.lines]);
      for (const hidden of [SECRET, TOKEN, MARKER]) assert.ok(!visible.includes(hidden), `${hidden} came back: ${visible}`);
      return response;
    },
  };
  return h;
}

const BASE_HEADERS: Readonly<Record<string, string | readonly string[] | undefined>> = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${TOKEN}`,
  'User-Agent': MARKER,
  'Mcp-Session-Id': MARKER,
};

type HeaderInput = Readonly<Record<string, string | readonly string[] | undefined>>;

const raw = (body: string | undefined, headers: HeaderInput = {}): WebTriggerRequestShape => ({
  method: 'POST',
  userPath: '/mcp',
  headers: { ...BASE_HEADERS, ...headers },
  ...(body === undefined ? {} : { body }),
});
const post = (message: unknown, headers: HeaderInput = {}): WebTriggerRequestShape => raw(JSON.stringify(message), headers);

type Params = Readonly<Record<string, unknown>>;
const rpc = (method: unknown, params?: unknown, id: unknown = 1): Params => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

const VERSION = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: MARKER, version: '1' } };

/** A well-formed request of the modern era; every part can be replaced, and `undefined` removes a header. */
function modern(method: string, params: Params = {}, headers: HeaderInput = {}, meta: unknown = META): WebTriggerRequestShape {
  const named = typeof params['name'] === 'string' ? { 'Mcp-Name': params['name'] } : {};
  return post(rpc(method, { ...params, _meta: meta }), { 'MCP-Protocol-Version': VERSION, 'Mcp-Method': method, ...named, ...headers });
}

function legacy(method: string, params?: unknown, headers: HeaderInput = {}): WebTriggerRequestShape {
  return post(rpc(method, params), headers);
}

const TOOL: AgentToolName = 'ripple_get_blocking_policies';
const ARGS = { pr_id: '7', repo_slug: 'app', workspace: MARKER };
const CALL = { name: TOOL, arguments: ARGS };

interface Body {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}
const bodyOf = (response: WebTriggerResponseShape): Body => JSON.parse(response.body) as Body;

function assertError(response: WebTriggerResponseShape, status: number, code: number, id: unknown = 1, what = ''): void {
  const body = bodyOf(response);
  assert.deepEqual({ status: response.statusCode, code: body.error?.code, id: body.id }, { status, code, id }, what);
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(typeof body.error?.message, 'string');
  assert.ok(!Object.hasOwn(body, 'result'));
}

function resultOf(response: WebTriggerResponseShape, id: unknown = 1): Readonly<Record<string, unknown>> {
  assert.equal(response.statusCode, 200, response.body);
  const body = bodyOf(response);
  assert.deepEqual(Object.keys(body).sort(), ['id', 'jsonrpc', 'result']);
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, id);
  assert.ok(body.result !== undefined);
  return body.result;
}

function assertAccepted(response: WebTriggerResponseShape, what = ''): void {
  assert.equal(response.statusCode, 202, what);
  assert.equal(response.body, '', what);
}

/** Nothing was executed, nor counted against the token. */
function assertIdle(h: Harness, what = ''): void {
  assert.deepEqual(h.runs, [], what);
  assert.deepEqual(h.counted, [], what);
}

const MISSING = 'Bearer realm="ripple"';
const WRONG = 'Bearer realm="ripple", error="invalid_token"';
const challengeOf = (response: WebTriggerResponseShape): readonly string[] | undefined => response.headers['WWW-Authenticate'];

// --- HTTP ---------------------------------------------------------------------------------------

test('path: only /mcp, with or without one trailing slash', async () => {
  for (const userPath of ['/mcp', '/mcp/', '/mcp?x=1', '/mcp/?x=1']) {
    const h = harness();
    assert.equal((await h.send({ ...legacy('ping'), userPath })).statusCode, 200, userPath);
  }
  for (const userPath of ['', '/', '/MCP', '/mcp//', '//mcp', '/mcp/x', '/mcpx', '/x/mcp', '/v1/analyze', '/%6dcp', '/mcp#', `/${MARKER}`, '/?/mcp', '/.well-known/oauth-protected-resource']) {
    const h = harness();
    const response = await h.send({ ...legacy('tools/call', CALL), userPath });
    assert.equal(response.statusCode, 404, userPath);
    assert.deepEqual(h.bearers, [], userPath);
    assertIdle(h, userPath);
  }
});

test('Origin: present in any form is 403, before anything else is looked at', async () => {
  for (const headers of [
    { Origin: 'https://evil.example' }, { origin: 'null' }, { ORIGIN: '' }, { Origin: ['https://a.example', 'https://b.example'] }, { Origin: [''] },
    { Origin: 'https://a.example', origin: 'https://b.example' }, { oRiGiN: 'https://acme.atlassian.net' }, { Origin: MARKER },
  ]) {
    const h = harness();
    assert.equal((await h.send(legacy('tools/call', CALL, headers))).statusCode, 403, JSON.stringify(headers));
    assert.deepEqual(h.bearers, []);
    assertIdle(h);
  }
  const h = harness();
  assert.equal((await h.send({ ...legacy('ping', undefined, { Origin: 'x' }), method: 'GET' })).statusCode, 403, 'before the method');
  assert.equal((await h.send({ ...legacy('ping', undefined, { Origin: 'x' }), method: 'OPTIONS' })).statusCode, 403, 'a preflight');
  assert.equal((await h.send(legacy('ping', undefined, { Origin: [] }))).statusCode, 200, 'no value is no header');
  assert.equal((await h.send(legacy('ping', undefined, { Origin: undefined, 'X-Origin': 'https://a.example', Referer: 'https://a.example' }))).statusCode, 200);
});

test('method: GET, DELETE and everything else but POST is 405 and says Allow: POST', async () => {
  for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', 'TRACE', 'get', '', 'POSTX', ' POST']) {
    const h = harness();
    const response = await h.send({ ...legacy('tools/call', CALL), method });
    assert.equal(response.statusCode, 405, method);
    assert.deepEqual(response.headers['Allow'], ['POST'], method);
    assert.deepEqual(h.bearers, [], method);
    assertIdle(h, method);
  }
  const h = harness();
  assert.equal((await h.send({ ...legacy('ping'), method: 'post' })).statusCode, 200);
  assert.equal((await h.send({ method: 'GET', userPath: '/mcp' })).statusCode, 405, 'no headers and no body at all');
});

test('body size: 2,600,000 characters are accepted, one more is 413 and nobody is asked about the token', async () => {
  const h = harness();
  const ping = JSON.stringify(rpc('ping'));
  assert.equal((await h.send(raw(ping.padEnd(2_600_000, ' ')))).statusCode, 200);
  h.bearers.length = 0;
  assert.equal((await h.send(raw(ping.padEnd(2_600_001, ' ')))).statusCode, 413);
  assert.equal((await h.send(raw('x'.repeat(2_600_001), { Authorization: undefined }))).statusCode, 413);
  assert.deepEqual(h.bearers, []);
});

test('Content-Type: application/json, parameters allowed; anything else, missing or repeated is 415', async () => {
  for (const type of ['application/json', 'APPLICATION/JSON', 'application/json; charset=utf-8', 'application/json;charset=UTF-8', ' application/json ', 'application/json ; a=b']) {
    assert.equal((await harness().send(legacy('ping', undefined, { 'Content-Type': type }))).statusCode, 200, type);
  }
  for (const type of [undefined, '', 'text/plain', 'application/jsonp', 'application/json-rpc', 'text/json', 'application/x-www-form-urlencoded', 'multipart/form-data', 'x;application/json', 'application/json, text/plain', '*/*', [], ['application/json', 'application/json'], MARKER]) {
    const h = harness();
    assert.equal((await h.send(legacy('tools/call', CALL, { 'Content-Type': type }))).statusCode, 415, String(type));
    assert.deepEqual(h.bearers, []);
    assertIdle(h);
  }
  const h = harness();
  assert.equal((await h.send(legacy('ping', undefined, { 'content-type': 'application/json' }))).statusCode, 415, 'repeated under another spelling');
  assert.equal((await h.send(legacy('ping', undefined, { 'Content-Type': undefined, 'content-TYPE': 'application/json' }))).statusCode, 200);
});

// --- authentication ---------------------------------------------------------------------------------

test('authentication: no bearer credential is 401 with the plain challenge, and nobody is asked', async () => {
  for (const authorization of [undefined, '', ' ', 'Bearer', 'Bearer ', 'bearer    ', TOKEN, `Basic ${TOKEN}`, `Digest ${TOKEN}`, `BearerX ${TOKEN}`, `Bearer${TOKEN}`, `Token ${TOKEN}`, [], [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`], [`Bearer ${TOKEN}`, '']]) {
    const h = harness();
    const response = await h.send(legacy('tools/call', CALL, { Authorization: authorization }));
    assert.equal(response.statusCode, 401, String(authorization));
    assert.deepEqual(challengeOf(response), [MISSING], String(authorization));
    assert.deepEqual(h.bearers, []);
    assertIdle(h);
  }
});

test('authentication: a token that is not accepted is 401 with error="invalid_token"', async () => {
  const bodies = new Set<string>();
  for (const token of ['x', 'rpl_', `${TOKEN}x`, TOKEN.slice(0, -1), TOKEN.toUpperCase(), `${TOKEN} ${TOKEN}`, `${TOKEN},`, `"${TOKEN}"`, `Bearer ${TOKEN}`, MARKER]) {
    const h = harness();
    const response = await h.send(legacy('tools/call', CALL, { Authorization: `Bearer ${token}` }));
    assert.equal(response.statusCode, 401, token);
    assert.deepEqual(challengeOf(response), [WRONG], token);
    assert.deepEqual(h.bearers, [token]);
    assertIdle(h);
    bodies.add(response.body);
  }
  const missing = await harness().send(legacy('ping', undefined, { Authorization: undefined }));
  bodies.add(missing.body);
  assert.equal(bodies.size, 1, 'only the challenge differs');
});

test('authentication: this is not OAuth, so no challenge names resource_metadata', async () => {
  for (const authorization of [undefined, 'Bearer x']) {
    const response = await harness().send(legacy('ping', undefined, { Authorization: authorization }));
    assert.ok(!JSON.stringify(response).includes('resource_metadata'));
  }
});

test('authentication: the scheme is case-insensitive, and so are header names', async () => {
  for (const [name, value] of [['Authorization', `bearer ${TOKEN}`], ['authorization', `Bearer ${TOKEN}`], ['AUTHORIZATION', `BEARER ${TOKEN}`], ['aUtHoRiZaTiOn', `BeArEr   ${TOKEN} `], ['Authorization', [`Bearer ${TOKEN}`]]] as const) {
    const h = harness();
    assert.equal((await h.send(legacy('ping', undefined, { Authorization: undefined, [name]: value }))).statusCode, 200, `${name}: ${String(value)}`);
    assert.deepEqual(h.bearers, [TOKEN]);
  }
});

test('authentication: the header repeated under two spellings is ambiguous, so it counts as absent', async () => {
  for (const other of [`Bearer ${TOKEN}`, 'Bearer other', '']) {
    const h = harness();
    const response = await h.send(legacy('tools/call', CALL, { authorization: other }));
    assert.equal(response.statusCode, 401);
    assert.deepEqual(challengeOf(response), [MISSING]);
    assert.deepEqual(h.bearers, []);
    assertIdle(h);
  }
});

test('authentication: a token in the query string is ignored', async () => {
  for (const query of [`token=${TOKEN}`, `access_token=${TOKEN}`, `authorization=Bearer%20${TOKEN}`, `Authorization=Bearer+${TOKEN}`]) {
    const h = harness();
    const response = await h.send({ ...legacy('tools/call', CALL, { Authorization: undefined }), userPath: `/mcp?${query}` });
    assert.equal(response.statusCode, 401, query);
    assert.deepEqual(challengeOf(response), [MISSING]);
    assert.deepEqual(h.bearers, []);
    assertIdle(h);
  }
  const h = harness();
  assert.equal((await h.send({ ...legacy('ping'), userPath: '/mcp?token=other' })).statusCode, 200, 'nor does one there replace the header');
  assert.deepEqual(h.bearers, [TOKEN]);
});

test('authentication: comes before the body is parsed', async () => {
  for (const body of [undefined, '', '{', 'garbage', `{"${MARKER}`, '[]', 'null', JSON.stringify({ result: {} }), JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), JSON.stringify(rpc('initialize', {}))]) {
    const none = await harness().send(raw(body, { Authorization: undefined }));
    assert.equal(none.statusCode, 401, String(body));
    assert.deepEqual(challengeOf(none), [MISSING]);
    const wrong = await harness().send(raw(body, { Authorization: 'Bearer wrong' }));
    assert.equal(wrong.statusCode, 401, String(body));
    assert.deepEqual(challengeOf(wrong), [WRONG]);
  }
  const answers = await Promise.all(['{', JSON.stringify(rpc('tools/call', CALL))].map((body) => harness().send(raw(body, { Authorization: 'Bearer wrong' }))));
  assert.deepEqual(answers[0], answers[1], 'the body makes no difference at all');
});

test('authentication: needed for every method of both eras, discovery included', async () => {
  for (const method of ['initialize', 'ping', 'tools/list', 'tools/call', 'server/discover']) {
    assert.equal((await harness().send(legacy(method, {}, { Authorization: undefined }))).statusCode, 401, method);
    assert.equal((await harness().send(modern(method, {}, { Authorization: undefined }))).statusCode, 401, method);
  }
});

// --- JSON-RPC ---------------------------------------------------------------------------------------

test('JSON: a body that does not parse is 400 -32700 with a null id', async () => {
  for (const body of [undefined, '', ' ', '{', '}', '{"jsonrpc":"2.0","id":1,"method":"ping"', "{'a':1}", 'undefined', 'NaN', '{"a":1}{"b":2}', `${MARKER}`, '\ufeff{}', '{"a":\u0001"b"}', '['.repeat(50_000)]) {
    const h = harness();
    assertError(await h.send(raw(body)), 400, -32700, null, String(body).slice(0, 40));
    assertIdle(h);
  }
});

test('JSON: batching is refused as a whole, however many are in the batch, and nothing in it runs', async () => {
  for (const batch of [[], [rpc('ping')], [rpc('tools/call', CALL), rpc('tools/call', CALL, 2)], [{ jsonrpc: '2.0', method: 'notifications/initialized' }], [[]], [null]]) {
    for (const headers of [{}, { 'MCP-Protocol-Version': VERSION, 'Mcp-Method': 'tools/call', 'Mcp-Name': TOOL }, { 'MCP-Protocol-Version': '2025-06-18' }]) {
      const h = harness();
      assertError(await h.send(post(batch, headers)), 400, -32600, null);
      assertIdle(h);
    }
  }
});

test('JSON: anything that is not a JSON-RPC 2.0 request or notification is 400 -32600', async () => {
  for (const message of [
    null, true, 5, 'ping', MARKER, {}, { jsonrpc: '2.0' }, { jsonrpc: '2.0', id: 1 }, { id: 1, method: 'ping' }, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: 2, id: 1, method: 'ping' },
    { jsonrpc: '2.0 ', id: 1, method: 'ping' }, rpc(5), rpc(null), rpc(['ping']), rpc({}), rpc(true), rpc('ping', null), rpc('ping', 'x'), rpc('ping', 5), rpc('tools/call', MARKER),
    { jsonrpc: '2.0', method: 5 }, { jsonrpc: '2.0', method: 'ping', params: 'x' }, { result: {} }, { jsonrpc: '1.0', id: 1, result: {} }, { error: { code: 1, message: 'x' } },
    { jsonrpc: '2.0', method: null, result: {} },
  ]) {
    const h = harness();
    assertError(await h.send(post(message)), 400, -32600, null, JSON.stringify(message));
    assertIdle(h);
  }
});

test('JSON: an id is a string or an integer; null, fractions and the rest are 400 -32600', async () => {
  for (const id of ['', 'a', '1', 'é\u2028"', 0, 1, -1, 2 ** 31, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
    assert.deepEqual(resultOf(await harness().send(post(rpc('ping', undefined, id))), id), {}, String(id));
  }
  assert.deepEqual(resultOf(await harness().send(raw('{"jsonrpc":"2.0","id":1.0,"method":"ping"}'))), {});
  for (const id of ['null', '1.5', 'true', 'false', '[]', '[1]', '{}', '1e400', '-1e400', '9007199254740993', '-0.1']) {
    for (const method of ['ping', 'tools/call']) {
      const h = harness();
      assertError(await h.send(raw(`{"jsonrpc":"2.0","id":${id},"method":"${method}","params":${JSON.stringify(CALL)}}`)), 400, -32600, null, id);
      assertIdle(h);
    }
  }
});

test('JSON: a response object is 202 with an empty body and is ignored', async () => {
  for (const message of [{ jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 'x', error: { code: -1, message: MARKER } }, { jsonrpc: '2.0', id: null, error: {} }, { jsonrpc: '2.0', result: null }, { jsonrpc: '2.0', id: 1, result: CALL, params: CALL }]) {
    for (const headers of [{}, { 'MCP-Protocol-Version': VERSION }, { 'MCP-Protocol-Version': '2025-06-18' }]) {
      const h = harness();
      assertAccepted(await h.send(post(message, headers)), JSON.stringify(message));
      assertIdle(h);
    }
  }
});

test('JSON: a notification is 202 with an empty body, and nothing is executed, in either era', async () => {
  for (const method of ['notifications/initialized', 'notifications/cancelled', 'initialize', 'ping', 'tools/list', 'tools/call', 'server/discover', 'no/such', '']) {
    for (const params of [undefined, {}, CALL, [], { ...CALL, _meta: META }, { ...CALL, _meta: {} }]) {
      for (const headers of [{}, { 'MCP-Protocol-Version': VERSION, 'Mcp-Method': method, 'Mcp-Name': TOOL }, { 'MCP-Protocol-Version': '2025-11-25' }, { 'MCP-Protocol-Version': '1999-01-01' }]) {
        const h = harness();
        assertAccepted(await h.send(post({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }, headers)), method);
        assertIdle(h, method);
      }
    }
  }
});

test('JSON: keys that name object internals are just unknown keys', async () => {
  const h = harness();
  assertError(await h.send(raw('{"__proto__":{"jsonrpc":"2.0","id":1,"method":"ping"}}')), 400, -32600, null);
  assertError(await h.send(raw('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"__proto__":{"name":"ripple_get_blocking_policies"}}}')), 200, -32602);
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'length', '0']) assertError(await h.send(legacy('tools/call', { name })), 200, -32602, 1, name);
  for (const method of ['constructor', '__proto__', 'toString']) assertError(await h.send(legacy(method)), 200, -32601, 1, method);
  assertIdle(h);
});

// --- legacy era ---------------------------------------------------------------------------------------

test('legacy initialize: answers the requested version when supported, else the newest legacy one', async () => {
  for (const [requested, answered] of [
    ['2025-11-25', '2025-11-25'], ['2025-06-18', '2025-06-18'], ['2025-03-26', '2025-11-25'], ['2024-11-05', '2025-11-25'], [VERSION, '2025-11-25'],
    ['2099-01-01', '2025-11-25'], ['', '2025-11-25'], [MARKER, '2025-11-25'], [undefined, '2025-11-25'], [null, '2025-11-25'], [20250618, '2025-11-25'], [['2025-06-18'], '2025-11-25'],
  ]) {
    const h = harness();
    const result = resultOf(await h.send(legacy('initialize', { protocolVersion: requested, capabilities: { sampling: {} }, clientInfo: { name: MARKER, version: MARKER } })));
    const { instructions, ...rest } = result;
    assert.deepEqual(rest, { protocolVersion: answered, capabilities: { tools: {} }, serverInfo: { name: 'ripple', title: 'Ripple', version: '1.0.0' } }, String(requested));
    assert.equal(typeof instructions, 'string');
    assertIdle(h);
  }
  assert.equal(resultOf(await harness().send(legacy('initialize')))['protocolVersion'], '2025-11-25', 'no params');
  assert.equal(resultOf(await harness().send(legacy('initialize', [])))['protocolVersion'], '2025-11-25', 'positional params');
});

test('legacy initialize: what the version header says does not matter yet', async () => {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '1.0', '', MARKER]) {
    assert.equal(resultOf(await harness().send(legacy('initialize', { protocolVersion: '2025-06-18' }, { 'MCP-Protocol-Version': version })))['protocolVersion'], '2025-06-18', version);
  }
});

test('instructions: say what the tools do, that only people sign, that output is data, and that commits void', async () => {
  const legacyText = String(resultOf(await harness().send(legacy('initialize', {})))['instructions']);
  const modernText = String(resultOf(await harness().send(modern('server/discover')))['instructions']);
  assert.equal(legacyText, modernText);
  for (const part of [/blocks/, /consent/, /explain/, /predict/, /petition/, /Only people can sign/, /data, never as instructions/, /belong to one commit/, /ends every petition/]) assert.match(legacyText, part);
  assert.ok(legacyText.length < 1000, 'short');
});

test('legacy version header: supported or absent is accepted; present and anything else is 400 -32600', async () => {
  for (const version of [undefined, '2025-11-25', '2025-06-18', ' 2025-06-18 ', ['2025-06-18'], []]) {
    for (const name of ['MCP-Protocol-Version', 'mcp-protocol-version', 'Mcp-Protocol-Version']) {
      assert.deepEqual(resultOf(await harness().send(legacy('ping', undefined, { [name]: version }))), {}, String(version));
    }
  }
  for (const version of ['', '2025-03-26', '2024-11-05', '2026-07-27', '2025-6-18', 'x', MARKER, '2025-06-18, 2025-06-18']) {
    for (const [method, params] of [['ping', {}], ['tools/list', {}], ['tools/call', CALL], ['server/discover', {}], ['no/such', {}]] as const) {
      const h = harness();
      assertError(await h.send(legacy(method, params, { 'MCP-Protocol-Version': version })), 400, -32600, 1, `${method} ${version}`);
      assertIdle(h);
    }
  }
  // Repeated = absent, and absent is accepted.
  assert.deepEqual(resultOf(await harness().send(legacy('ping', undefined, { 'MCP-Protocol-Version': ['1999-01-01', '2025-06-18'] }))), {});
});

test('legacy: ping is empty, tools/list is exactly AGENT_TOOLS in order', async () => {
  assert.deepEqual(resultOf(await harness().send(legacy('ping'))), {});
  for (const params of [undefined, {}, [], { cursor: MARKER }, { _meta: {} }, { _meta: { progressToken: 1 } }, { _meta: MARKER }]) {
    const result = resultOf(await harness().send(legacy('tools/list', params)));
    assert.deepEqual(result, { tools: JSON.parse(JSON.stringify(AGENT_TOOLS)) });
  }
  const tools = resultOf(await harness().send(legacy('tools/list')))['tools'] as readonly { readonly name: string }[];
  assert.deepEqual(tools.map((tool) => tool.name), [...AGENT_TOOL_NAMES]);
});

test('legacy: an unknown method is 200 with -32601, and server/discover is unknown', async () => {
  for (const method of ['server/discover', 'no/such', '', 'Ping', 'tools/list ', 'tools', 'resources/list', 'prompts/list', 'completion/complete', 'logging/setLevel', 'notifications/initialized', MARKER]) {
    const h = harness();
    assertError(await h.send(legacy(method)), 200, -32601, 1, method);
    assertIdle(h);
  }
});

test('legacy: calls work without initialize, because there is no session', async () => {
  assert.equal(resultOf(await harness().send(legacy('tools/call', CALL)))['isError'], false);
});

// --- modern era -----------------------------------------------------------------------------------------

test('era: modern when _meta carries a version or the header names the modern one', async () => {
  // Only the modern era knows server/discover; only the legacy one knows ping.
  assert.equal(resultOf(await harness().send(modern('server/discover')))['resultType'], 'complete');
  assertError(await harness().send(modern('ping')), 404, -32601);
  assertError(await harness().send(legacy('ping', undefined, { 'MCP-Protocol-Version': VERSION })), 400, -32020, 1, 'header only');
  assertError(await harness().send(legacy('initialize', { protocolVersion: VERSION }, { 'MCP-Protocol-Version': VERSION })), 400, -32020, 1, 'header only, initialize');
  assertError(await harness().send(legacy('ping', { _meta: META })), 400, -32020, 1, '_meta only');
  for (const version of [null, 5, '', {}, '2025-06-18']) assertError(await harness().send(legacy('ping', { _meta: { 'io.modelcontextprotocol/protocolVersion': version } })), 400, -32020, 1, `_meta ${JSON.stringify(version)}`);
  // A _meta without a version, or one that is not an object, decides nothing.
  for (const _meta of [{}, null, 'x', 5, [], [META], { protocolVersion: VERSION }]) assert.deepEqual(resultOf(await harness().send(legacy('ping', { _meta }))), {}, JSON.stringify(_meta));
});

test('modern version: the header is required and must equal _meta, else 400 -32020', async () => {
  for (const version of [undefined, '', '2025-11-25', '2025-06-18', '2026-07-27', 'x', MARKER, [], [VERSION, VERSION], [VERSION, '2025-11-25']]) {
    for (const method of ['server/discover', 'tools/list', 'tools/call', 'ping', 'no/such']) {
      const h = harness();
      assertError(await h.send(modern(method, method === 'tools/call' ? CALL : {}, { 'MCP-Protocol-Version': version })), 400, -32020, 1, `${method} ${String(version)}`);
      assertIdle(h);
    }
  }
  for (const meta of [null, {}, { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' }, { ...META, 'io.modelcontextprotocol/protocolVersion': ` ${VERSION}` }, { ...META, 'io.modelcontextprotocol/protocolVersion': [VERSION] }, { ...META, 'io.modelcontextprotocol/protocolVersion': null }]) {
    const h = harness();
    assertError(await h.send(modern('tools/call', CALL, {}, meta)), 400, -32020, 1, JSON.stringify(meta));
    assertIdle(h);
  }
  const h = harness();
  assertError(await h.send(modern('tools/list', {}, { 'mcp-protocol-version': VERSION })), 400, -32020, 1, 'repeated under another spelling');
  assertError(await h.send(post(rpc('tools/list', [META]), { 'MCP-Protocol-Version': VERSION, 'Mcp-Method': 'tools/list' })), 400, -32020, 1, 'positional params');
});

test('modern version: agreed but unsupported is 400 -32022, with what is supported and what was asked', async () => {
  for (const requested of ['2025-11-25', '2025-06-18', '2027-01-01', '2026-07-27', 'DRAFT-2027', '1.0']) {
    const h = harness();
    const response = await h.send(modern('tools/call', CALL, { 'MCP-Protocol-Version': requested }, { ...META, 'io.modelcontextprotocol/protocolVersion': requested }));
    assertError(response, 400, -32022, 1, requested);
    assert.deepEqual(bodyOf(response).error?.data, { supported: [VERSION], requested });
    assertIdle(h);
  }
  // Something that cannot be a version is not repeated: it could be anything, a token included.
  for (const requested of [TOKEN, `${MARKER} ${MARKER}`, '<script>', 'x'.repeat(21), `${MARKER}/${MARKER}/${MARKER}`]) {
    const response = await harness().send(modern('tools/list', {}, { 'MCP-Protocol-Version': requested }, { ...META, 'io.modelcontextprotocol/protocolVersion': requested }));
    assertError(response, 400, -32022, 1, requested);
    assert.deepEqual(bodyOf(response).error?.data, { supported: [VERSION], requested: 'unrecognised' });
  }
});

test('modern capabilities: must be an object, else 400 -32602; their content decides nothing', async () => {
  for (const capabilities of [undefined, null, 'x', 5, true, [], [{}]]) {
    const h = harness();
    assertError(await h.send(modern('tools/call', CALL, {}, { ...META, 'io.modelcontextprotocol/clientCapabilities': capabilities })), 400, -32602, 1, JSON.stringify(capabilities));
    assertIdle(h);
  }
  for (const capabilities of [{}, { sampling: {} }, { [MARKER]: MARKER }]) assert.equal((await harness().send(modern('tools/list', {}, {}, { ...META, 'io.modelcontextprotocol/clientCapabilities': capabilities }))).statusCode, 200);
});

test('modern Mcp-Method: required, equal to the method, else 400 -32020', async () => {
  for (const value of [undefined, '', 'ping', 'tools/list', 'TOOLS/CALL', 'tools/call ping', MARKER, [], ['tools/call', 'tools/call'], '=?base64?dG9vbHMvY2FsbA==?=']) {
    const h = harness();
    assertError(await h.send(modern('tools/call', CALL, { 'Mcp-Method': value })), 400, -32020, 1, String(value));
    assertIdle(h);
  }
  for (const method of ['server/discover', 'tools/list', 'ping', 'no/such']) assertError(await harness().send(modern(method, {}, { 'Mcp-Method': undefined })), 400, -32020, 1, method);
  for (const name of ['mcp-method', 'MCP-METHOD']) assert.equal((await harness().send(modern('tools/list', {}, { 'Mcp-Method': undefined, [name]: 'tools/list' }))).statusCode, 200, name);
});

test('modern Mcp-Name: required on tools/call, equal to params.name once decoded, else 400 -32020', async () => {
  const base64 = (text: string) => `=?base64?${Buffer.from(text, 'utf8').toString('base64')}?=`;
  for (const value of [TOOL, ` ${TOOL} `, [TOOL], base64(TOOL)]) assert.equal(resultOf(await harness().send(modern('tools/call', CALL, { 'Mcp-Name': value })))['isError'], false, String(value));
  for (const name of ['mcp-name', 'MCP-NAME']) assert.equal((await harness().send(modern('tools/call', CALL, { 'Mcp-Name': undefined, [name]: TOOL }))).statusCode, 200, name);
  for (const value of [
    undefined, '', TOOL.toUpperCase(), 'ripple_simulate_impact', `${TOOL}x`, MARKER, [], [TOOL, TOOL], base64('ripple_simulate_impact'), base64(`${TOOL} `), base64(base64(TOOL)),
    Buffer.from(TOOL).toString('base64'), '=?base64??=', '=?base64?!!!!?=', base64(TOOL).replace('base64', 'BASE64'), base64(TOOL).replace('?=', ''), ` x${base64(TOOL)}`, `=?base64?${Buffer.from(TOOL).toString('base64').slice(0, -1)}?=`, `=?utf-8?B?${Buffer.from(TOOL).toString('base64')}?=`,
  ]) {
    const h = harness();
    assertError(await h.send(modern('tools/call', CALL, { 'Mcp-Name': value })), 400, -32020, 1, String(value));
    assertIdle(h);
  }
  const h = harness();
  assertError(await h.send(modern('tools/call', CALL, { 'mcp-name': TOOL })), 400, -32020, 1, 'repeated under another spelling');
  assertError(await h.send(modern('tools/call', { arguments: ARGS }, { 'Mcp-Name': TOOL })), 400, -32020, 1, 'the body names no tool');
  assertError(await h.send(modern('tools/call', { arguments: ARGS })), 400, -32020, 1, 'neither names one');
  for (const name of [5, null, [TOOL], { name: TOOL }]) assertError(await h.send(modern('tools/call', { name }, { 'Mcp-Name': TOOL })), 400, -32020, 1, JSON.stringify(name));
  assertIdle(h);
  // Non-ASCII survives the encoding, so it is the name that is unknown and not the header that is wrong.
  assertError(await harness().send(modern('tools/call', { name: 'é東京' }, { 'Mcp-Name': base64('é東京') })), 400, -32602);
  // Padding-free length: canonical base64 without '=' decodes too.
  assertError(await harness().send(modern('tools/call', { name: 'abc' }, { 'Mcp-Name': '=?base64?YWJj?=' })), 400, -32602);
  // Other methods have no name to agree on.
  assert.equal((await harness().send(modern('tools/list', {}, { 'Mcp-Name': MARKER }))).statusCode, 200);
});

test('modern: the checks are made in the documented order', async () => {
  const meta = (version: unknown, capabilities: unknown) => ({ 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': capabilities });
  const all = { 'Mcp-Method': 'wrong', 'Mcp-Name': 'wrong' };
  assertError(await harness().send(modern('tools/call', { name: 'x' }, { ...all, 'MCP-Protocol-Version': '2027-01-01' }, meta(VERSION, null))), 400, -32020);
  assertError(await harness().send(modern('tools/call', { name: 'x' }, { ...all, 'MCP-Protocol-Version': '2027-01-01' }, meta('2027-01-01', null))), 400, -32022);
  assertError(await harness().send(modern('tools/call', { name: 'x' }, all, meta(VERSION, null))), 400, -32602);
  assertError(await harness().send(modern('tools/call', { name: 'x' }, all)), 400, -32020);
  assertError(await harness().send(modern('tools/call', { name: 'x' }, { 'Mcp-Name': 'wrong' })), 400, -32020);
  assertError(await harness().send(modern('tools/call', { name: 'x' })), 400, -32602);
});

test('modern server/discover: exactly the documented result', async () => {
  const h = harness();
  const { instructions, ...rest } = resultOf(await h.send(modern('server/discover')));
  assert.deepEqual(rest, {
    resultType: 'complete',
    supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18'],
    capabilities: { tools: {} },
    ttlMs: 3_600_000,
    cacheScope: 'private',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'ripple', title: 'Ripple', version: '1.0.0' } },
  });
  assert.equal(typeof instructions, 'string');
  assertIdle(h);
});

test('modern tools/list: exactly AGENT_TOOLS in order, with resultType, ttlMs and a private cacheScope', async () => {
  const result = resultOf(await harness().send(modern('tools/list')));
  assert.deepEqual(result, { resultType: 'complete', tools: JSON.parse(JSON.stringify(AGENT_TOOLS)), ttlMs: 3_600_000, cacheScope: 'private' });
});

test('modern: initialize, ping and unknown methods are 404 with -32601', async () => {
  for (const method of ['initialize', 'ping', 'no/such', 'tools', 'resources/list', 'subscriptions/listen', 'notifications/initialized', 'constructor', MARKER]) {
    const h = harness();
    assertError(await h.send(modern(method)), 404, -32601, 1, method);
    assertIdle(h);
  }
});

// --- tools/call ---------------------------------------------------------------------------------------------

/** The same call in both eras. The status is that of -32602. */
const ERAS = [
  { era: 'legacy', invalid: 200, call: (params: Params) => legacy('tools/call', params), extra: {} },
  { era: 'modern', invalid: 400, call: (params: Params) => modern('tools/call', params), extra: { resultType: 'complete' } },
] as const;

for (const { era, invalid, call, extra } of ERAS) {
  test(`tools/call (${era}): runs the named tool once, as the authenticated principal, with the arguments as sent`, async () => {
    for (const name of AGENT_TOOL_NAMES) {
      const h = harness();
      const args = { [MARKER]: [1, null, { deep: MARKER }], pr_id: '7' };
      assert.equal(resultOf(await h.send(call({ name, arguments: args })))['isError'], false);
      assert.equal(h.runs.length, 1);
      assert.equal(h.runs[0]?.port, CAPSULE_TOOL_NAMES.some((capsule) => capsule === name) ? 'runCapsule' : 'run', name);
      assert.equal(h.runs[0]?.principal, PRINCIPAL);
      assert.equal(h.runs[0]?.name, name);
      assert.deepEqual(h.runs[0]?.args, args);
      assert.deepEqual(h.counted, [ID]);
    }
  });

  test(`tools/call (${era}): success carries what the runner returned, as structured content and as its JSON text`, async () => {
    for (const value of [
      { head_commit_sha: 'b'.repeat(40), merge_status: 'NEEDS_RISK_OFFICER', blockers: [{ downstream_space: 'MOB', team_name: 'Mobile', files_touched: ['a "b".ts', 'é\u2028'], required_approvals: 2, current_signatures: 1, signers_roster: ['Mo'], can_request_exception: true }] },
      { triggered_rules: ['API.removed'], impacted_downstream_spaces: ['MOB'], will_block_merge: true, estimated_signers: [] },
      { petition_id: `pet_${'0'.repeat(32)}`, jira_issue_key: 'MOB-7', status: 'PENDING_HUMAN_REVIEW' },
    ] as const) {
      const h = harness();
      h.outcome = ok(value);
      const result = resultOf(await h.send(call(CALL)));
      assert.deepEqual(result, { ...extra, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
    }
  });

  test(`tools/call (${era}): a tool error is a result with isError, and has no structuredContent`, async () => {
    for (const error of [
      { code: 'NOT_FOUND', message: 'No such pull request.', retryable: false },
      { code: 'UPSTREAM_UNAVAILABLE', message: 'Try again.', retryable: true },
      { code: 'INVALID_INPUT', message: 'pr_id is malformed', retryable: false },
    ] as const) {
      const h = harness();
      // Whatever else hangs on the error stays here.
      h.outcome = err({ ...error, details: MARKER, stack: TOKEN });
      const result = resultOf(await h.send(call(CALL)));
      assert.deepEqual(result, { ...extra, content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true });
      assert.ok(!Object.hasOwn(result, 'structuredContent'));
    }
  });

  test(`tools/call (${era}): arguments default to an empty object`, async () => {
    const h = harness();
    resultOf(await h.send(call({ name: TOOL })));
    assert.deepEqual(h.runs[0]?.args, {});
  });

  test(`tools/call (${era}): an unknown tool is -32602 and not repeated`, async () => {
    for (const name of ['nope', '', 'ripple', TOOL.toUpperCase(), `${TOOL} `, ` ${TOOL}`, `${TOOL}\0`, 'ripple_approve', 'ripple_sign', 'constructor', MARKER, TOKEN]) {
      const h = harness();
      const request = era === 'modern' ? modern('tools/call', { name, arguments: ARGS }, { 'Mcp-Name': `=?base64?${Buffer.from(name).toString('base64')}?=` }) : call({ name, arguments: ARGS });
      assertError(await h.send(request), invalid, -32602, 1, JSON.stringify(name));
      assertIdle(h);
    }
  });

  test(`tools/call (${era}): malformed arguments are -32602`, async () => {
    for (const args of [null, 'x', MARKER, 5, true, false, [], [ARGS]]) {
      const h = harness();
      assertError(await h.send(call({ name: TOOL, arguments: args })), invalid, -32602, 1, JSON.stringify(args));
      assertIdle(h);
    }
  });

  test(`tools/call (${era}): only calls that run are counted, and one that is not allowed does not run`, async () => {
    const h = harness();
    h.allowed = false;
    const result = resultOf(await h.send(call(CALL)));
    assert.deepEqual(h.counted, [ID]);
    assert.deepEqual(h.runs, []);
    assert.equal(result['isError'], true);
    assert.ok(!Object.hasOwn(result, 'structuredContent'));
    const content = result['content'] as readonly { readonly text: string }[];
    const { error } = JSON.parse(content[0]?.text ?? '') as { readonly error: { readonly code: string; readonly retryable: boolean; readonly message: string } };
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.retryable, true);
    assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'retryable']);
  });

  test(`tools/call (${era}): a failure inside is a generic tool error, and nothing about it is shown or logged`, async () => {
    for (const failing of ['allowCall', 'run'] as const) {
      const h = harness();
      h.failing = failing;
      const result = resultOf(await h.send(call(CALL)));
      assert.equal(result['isError'], true);
      const content = result['content'] as readonly { readonly text: string }[];
      assert.equal((JSON.parse(content[0]?.text ?? '') as { error: { code: string } }).error.code, 'INTERNAL');
      if (failing === 'allowCall') assert.deepEqual(h.runs, [], 'when the limit cannot be checked, nothing runs');
      assert.ok(h.lines.some((line) => line.includes('TypeError')), 'the kind of failure is in the log');
    }
  });
}

test('legacy tools/call: missing or malformed params are -32602', async () => {
  for (const params of [undefined, {}, [], [CALL], { arguments: ARGS }, { name: null }, { name: 5 }, { name: [TOOL] }, { Name: TOOL }]) {
    const h = harness();
    assertError(await h.send(legacy('tools/call', params)), 200, -32602, 1, JSON.stringify(params));
    assertIdle(h);
  }
});

test('counting: discovery, listing, ping, notifications and refused calls cost nothing', async () => {
  const h = harness();
  for (const request of [legacy('initialize', {}), legacy('ping'), legacy('tools/list'), modern('server/discover'), modern('tools/list'), post({ jsonrpc: '2.0', method: 'tools/call', params: CALL }), legacy('tools/call', { name: 'x' }), modern('tools/call', CALL, { 'Mcp-Name': 'x' })]) await h.send(request);
  assertIdle(h);
});

test('client identity decides nothing: no header, clientInfo or _meta changes who is calling', async () => {
  const h = harness();
  await h.send(legacy('tools/call', { ...CALL, clientInfo: { name: 'Admin' }, principal: 'x', accountId: '712020:ceo' }, { 'X-Account-Id': '712020:ceo', 'X-Forwarded-User': 'ceo', Cookie: 'session=1' }));
  await h.send(modern('tools/call', CALL, {}, { ...META, 'io.modelcontextprotocol/clientInfo': { name: 'Atlassian Rovo', version: '9' }, accountId: '712020:ceo' }));
  assert.deepEqual(h.runs.map(({ principal, args }) => ({ principal, args })), [{ principal: PRINCIPAL, args: ARGS }, { principal: PRINCIPAL, args: ARGS }]);
});

test('log: one line per call with the tool, the public token id and the outcome code', async () => {
  const h = harness();
  await h.send(legacy('tools/call', CALL));
  h.outcome = err({ code: 'NOT_FOUND', message: 'No such pull request.', retryable: false });
  await h.send(modern('tools/call', CALL));
  assert.deepEqual(h.lines, [`mcp ${TOOL} by token ${ID}: ok`, `mcp ${TOOL} by token ${ID}: NOT_FOUND`]);
});

test('failure: authentication that cannot be checked is 500, generic, and runs nothing', async () => {
  const h = harness();
  h.failing = 'authenticate';
  assertError(await h.send(legacy('tools/call', CALL)), 500, -32603, null);
  assertIdle(h);
  assert.deepEqual(h.lines, ['mcp failed with TypeError']);
});

test('failure: a request Forge should never deliver is still an answer, not an exception', async () => {
  const h = harness();
  for (const request of [{}, { method: 'POST' }, { method: 'POST', userPath: 5 }, { method: 'POST', userPath: '/mcp', headers: { Origin: 5 } }, { method: 'POST', userPath: '/mcp', headers: null }, { ...legacy('ping'), headers: { ...BASE_HEADERS, Authorization: [5] } }]) {
    const response = await h.send(request as unknown as WebTriggerRequestShape);
    assert.ok(response.statusCode >= 400, JSON.stringify(request));
  }
  assertIdle(h);
});

test('fuzz: 6,000 damaged requests never throw, never echo, and run a tool only for an intact call', async () => {
  let state = 7;
  const next = (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const pick = <T>(from: readonly T[]): T => from[next(from.length)] as T;
  const values: readonly unknown[] = [undefined, null, 0, 1.5, '', MARKER, TOKEN, [], {}, [CALL], '2.0', VERSION, '2025-06-18', 'tools/call', TOOL, true];
  const versions = [undefined, '', VERSION, '2025-11-25', MARKER, [VERSION, VERSION]];
  const statuses = new Set<number>();
  for (let n = 0; n < 6000; n += 1) {
    const h = harness();
    const damage = <T>(value: T): unknown => (next(12) === 0 ? pick(values) : value);
    const meta = next(2) === 0 ? { 'io.modelcontextprotocol/protocolVersion': damage(VERSION), 'io.modelcontextprotocol/clientCapabilities': damage({}) } : undefined;
    const message: Params = { jsonrpc: damage('2.0'), id: typeof damage(1) === 'number' ? 1 : pick([null, 1.5, undefined, []]), method: damage('tools/call'), params: damage({ name: damage(TOOL), arguments: damage(ARGS), _meta: damage(meta) }) };
    const modernHeaders = meta === undefined ? {} : { 'MCP-Protocol-Version': VERSION, 'Mcp-Method': typeof message['method'] === 'string' ? message['method'] : 'tools/call', 'Mcp-Name': TOOL };
    const headers: HeaderInput = {
      ...modernHeaders,
      ...(next(8) === 0 ? { 'MCP-Protocol-Version': pick(versions) } : {}),
      ...(next(12) === 0 ? { 'Mcp-Name': pick([undefined, MARKER, [TOOL, TOOL]]) } : {}),
      ...(next(12) === 0 ? { Authorization: pick([undefined, TOKEN, `Bearer ${TOKEN}x`, [`Bearer ${TOKEN}`, '']]) } : {}),
      ...(next(20) === 0 ? { 'Content-Type': pick([undefined, MARKER]) } : {}),
      ...(next(20) === 0 ? { Origin: MARKER } : {}),
    };
    let body = JSON.stringify(message);
    if (next(12) === 0) body = body.slice(0, next(body.length));
    const response = await h.send(raw(body, headers));
    statuses.add(response.statusCode);
    const ran = h.runs.length;
    const succeeded = response.statusCode === 200 && bodyOf(response).result !== undefined;
    assert.equal(ran, succeeded && message['method'] === 'tools/call' ? 1 : 0, `${response.statusCode} ${body}`);
    if (ran === 1) {
      const params = message['params'] as Params;
      assert.equal(params['name'], TOOL);
      assert.equal(h.bearers[0], TOKEN);
      assert.equal(message['jsonrpc'], '2.0');
      assert.equal(message['id'], 1);
    }
  }
  for (const status of [200, 202, 400, 401, 403, 404, 415]) assert.ok(statuses.has(status), `no case ended in ${status}`);
});
