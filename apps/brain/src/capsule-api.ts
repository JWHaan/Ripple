/**
 * The Reprobase capsule API, for `npx reprobase run` (web trigger `reprobase-api`).
 *
 *   GET /v1/capsules/{cap_id}   Authorization: Bearer rpb_…   -> 200 { v, capsule }
 *
 * The bearer token is the only authority and is checked before anything else. Every refusal of a
 * token looks the same. Capsules hold redacted state only, so the body is safe to hand over whole.
 */
import { jsonResponse, type WebTriggerRequestShape, type WebTriggerResponseShape } from '@ripple/contracts';
import type { Capsule } from '@ripple/capsule';
import type { CapsuleCaller } from './capsule-tokens.ts';
import { bearerOf } from './mcp/protocol.ts';

export const CAPSULE_API_VERSION = 1;

export interface CapsuleApiPorts {
  authenticate(bearer: string): Promise<CapsuleCaller | null>;
  /** Takes one of this minute's calls for the token; false = none left. */
  allowCall(tokenId: string): Promise<boolean>;
  findCapsule(capsuleId: string): Promise<Capsule | null>;
  log(line: string): void;
}

const CAPSULE_PATH = /^\/v1\/capsules\/(cap_[0-9a-f]{16})$/;

function reply(statusCode: number, body: object, extra: Readonly<Record<string, readonly string[]>> = {}): WebTriggerResponseShape {
  const base = jsonResponse(statusCode, body);
  return { ...base, headers: { ...base.headers, 'Cache-Control': ['no-store'], ...extra } };
}

const refuse = (statusCode: number, code: string, message: string, extra?: Readonly<Record<string, readonly string[]>>): WebTriggerResponseShape =>
  reply(statusCode, { v: CAPSULE_API_VERSION, error: { code, message } }, extra);

export async function handleCapsuleApi(ports: CapsuleApiPorts, request: WebTriggerRequestShape): Promise<WebTriggerResponseShape> {
  const bearer = bearerOf(request.headers);
  const caller = bearer === null ? null : await ports.authenticate(bearer);
  if (caller === null) return refuse(401, 'UNAUTHORIZED', 'A valid Reprobase CLI token is required.', { 'WWW-Authenticate': ['Bearer realm="reprobase"'] });
  if (!(await ports.allowCall(caller.tokenId))) return refuse(429, 'RATE_LIMITED', 'Too many calls this minute. Try again shortly.', { 'Retry-After': ['60'] });

  const path = request.userPath.replace(/\/+$/, '');
  const match = CAPSULE_PATH.exec(path);
  if (match?.[1] === undefined) return refuse(404, 'NOT_FOUND', 'No such route.');
  if (request.method.toUpperCase() !== 'GET') return refuse(405, 'METHOD_NOT_ALLOWED', 'Only GET is supported.', { Allow: ['GET'] });
  if (!caller.scopes.includes('read')) return refuse(403, 'FORBIDDEN', 'This token may not read capsules.');

  const capsule = await ports.findCapsule(match[1]);
  ports.log(`capsule api: ${caller.tokenId} read ${match[1]}: ${capsule === null ? 'not found' : 'ok'}`);
  if (capsule === null) return refuse(404, 'NOT_FOUND', 'No such capsule.');
  return reply(200, { v: CAPSULE_API_VERSION, capsule });
}
