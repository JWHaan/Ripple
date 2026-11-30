/** Admin settings: validated on save, and read back with defaults. Pure. */
import { decodeValue, err, ok, parseAccountId, parseSpaceKey, type Result } from '@ripple/contracts';
import { z } from 'zod';
import type { AdminSettings } from './ui-contract.ts';

export const MAX_RISK_OFFICERS = 20;

const settingsSchema = z.object({
  riskProjectKey: z
    .string()
    .trim()
    .refine((value) => value === '' || parseSpaceKey(value) !== null, 'project key must look like PLAT or empty'),
  issueType: z.string().trim().min(1).max(60),
  overrideStatus: z.string().trim().max(100),
  riskOfficers: z
    .array(z.string().trim())
    .max(MAX_RISK_OFFICERS)
    .refine((ids) => ids.every((id) => parseAccountId(id) !== null), 'every risk officer must be an account id')
    .refine((ids) => new Set(ids).size === ids.length, 'risk officers must be listed once'),
}).strict();

/** Validates admin input. The returned value is safe to store and compare. */
export function parseSettings(raw: unknown): Result<AdminSettings, string> {
  const decoded = decodeValue(settingsSchema, raw);
  return decoded.ok ? ok(decoded.value) : err(decoded.error.message);
}
