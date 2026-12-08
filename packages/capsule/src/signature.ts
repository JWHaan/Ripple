/**
 * Failure signatures. Two runs fail "the same way" when their signatures are equal: same error
 * class, same message once ids, numbers and timestamps are stripped, same top in-app frame.
 *
 * Minimisation keeps the signature of the original failure. A probe that fails some other way is
 * a pass for the predicate and is reported as a second failure found.
 */
import { createHash } from 'node:crypto';
import { stableJson } from '@ripple/contracts';
import type { Failure } from './state.ts';

export interface FailureSignature {
  /** sha256 hex over the three parts below. */
  readonly hash: string;
  readonly errorClass: string;
  readonly message: string;
  /** Top in-app frame, or `-` when the failure has none. */
  readonly frame: string;
}

const MAX_MESSAGE_CHARS = 500;
const MAX_FRAMES = 8;

/** Replaces the parts of a message that vary between runs of the same bug with placeholders. */
export function normaliseMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, '<time>')
    .replace(/[^\s@'"(),<>]+@[^\s@'"(),<>]+\.[a-z]{2,}/gi, '<email>')
    .replace(/\b[a-z][a-z0-9]*[_-][a-z0-9_-]*\d[a-z0-9_-]*\b/gi, '<id>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/-?\d+(?:[.,]\d+)*/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE_CHARS);
}

export function signatureOf(failure: Failure): FailureSignature {
  const errorClass = failure.errorClass.trim() || 'Error';
  const message = normaliseMessage(failure.message);
  const frame = failure.frames[0] ?? '-';
  const hash = createHash('sha256').update(`reprobase/signature/v1\n${stableJson([errorClass, message, frame])}`, 'utf8').digest('hex');
  return { hash, errorClass, message, frame };
}

export const sameSignature = (a: FailureSignature, b: FailureSignature): boolean => a.hash === b.hash;

/**
 * Function names from a V8 stack, innermost first. Anonymous functions, runtime built-ins
 * (`Array.filter (<anonymous>)`), `node:` internals and dependencies are skipped, so what is left
 * is the application's own code. Line numbers are dropped: they move between builds.
 */
export function inAppFrames(stack: string): string[] {
  const frames: string[] = [];
  for (const line of stack.split('\n')) {
    const match = /^\s*at (?:async )?(.+?) \((.+)\)\s*$/.exec(line);
    if (!match) continue;
    const [, rawName = '', location = ''] = match;
    if (location === '<anonymous>' || location === 'native' || location.startsWith('node:') || location.includes('node_modules')) continue;
    const name = rawName.replace(/^(?:Object|Module|new) /, '').replace(/^Object\./, '').replace(/ \[as [^\]]+\]$/, '');
    if (name === '' || name === '<anonymous>') continue;
    frames.push(name);
    if (frames.length === MAX_FRAMES) break;
  }
  return frames;
}

/** A failure from a thrown value. Never keeps the stack itself, which can carry paths and data. */
export function failureFromError(cause: unknown): Failure {
  if (cause instanceof Error) {
    return { errorClass: cause.name || 'Error', message: cause.message, frames: inAppFrames(cause.stack ?? '') };
  }
  return { errorClass: 'NonErrorThrown', message: typeof cause === 'string' ? cause : '', frames: [] };
}
