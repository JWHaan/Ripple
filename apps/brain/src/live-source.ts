/**
 * Live mode: customers come from the site's own state export over HTTPS, and scenarios run there
 * too, against the site's own code (docs/state-format.md, "Live mode protocol"). Everything that
 * comes back is decoded before use. Raw states are handed to `reproduce` and nowhere else.
 */
import { parseCustomerState, type CustomerState, type Outcome, type RedactionPolicy, type Scenario, type StateAdapter } from '@ripple/capsule';
import { decodeValue, err, ok, type Result } from '@ripple/contracts';
import { z } from 'zod';
import type { CapsuleCase, CapsuleSource } from './capsules.ts';
import type { CapsuleTenantOption } from './ui-contract.ts';

/** A failure of the source itself: shown as such, never as a reproduction result. */
export class SourceUnavailable extends Error {
  override readonly name = 'SourceUnavailable';
}

/** HTTPS to the export, with the secret already attached. Paths start with `/reprobase/v1/`. */
export interface LiveHttp {
  get(path: string): Promise<Result<unknown, string>>;
  post(path: string, body: object): Promise<Result<unknown, string>>;
}

const MAX_TENANTS = 200;
const MAX_POPULATION = 5000;

const manifestSchema = z.object({
  builds: z.array(z.string().min(1).max(40)).min(1).max(20),
  recordFields: z.record(z.string(), z.record(z.string(), z.enum(['secret', 'pii']))),
});
const tenantsSchema = z.object({
  tenants: z.array(z.object({ id: z.string().min(1).max(120), label: z.string().min(1).max(120), summary: z.string().max(300) })).max(MAX_TENANTS),
});
const jsonValue: z.ZodType<unknown> = z.unknown();
const scenarioSchema = z.object({
  id: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  steps: z.array(z.object({ op: z.string().min(1).max(80), args: z.record(z.string(), jsonValue) })).min(1).max(50),
});
const caseSchema = z.object({ failing: jsonValue, baseline: jsonValue, scenario: scenarioSchema, build: z.string().min(1).max(40) });
const populationSchema = z.object({ states: z.array(jsonValue).max(MAX_POPULATION) });
const outcomeSchema = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), failure: z.object({ errorClass: z.string().min(1).max(200), message: z.string().max(2000), frames: z.array(z.string().max(500)).max(100) }) }),
]);

async function decoded<T>(result: Promise<Result<unknown, string>>, schema: z.ZodType<T>, what: string): Promise<T> {
  const response = await result;
  if (!response.ok) throw new SourceUnavailable(`The state export did not answer (${what}): ${response.error}`);
  const value = decodeValue(schema, response.value);
  if (!value.ok) throw new SourceUnavailable(`The state export answered ${what} in an unexpected shape.`);
  return value.value;
}

function state(raw: unknown, what: string): CustomerState {
  const parsed = parseCustomerState(raw);
  if (!parsed.ok) throw new SourceUnavailable(`The state export sent an invalid ${what} state: ${parsed.error}`);
  return parsed.value;
}

/** Reads the export's manifest, then serves customers and runs from it. */
export async function liveSource(http: LiveHttp): Promise<Result<CapsuleSource, string>> {
  let manifest: z.infer<typeof manifestSchema>;
  try {
    manifest = await decoded(http.get('/reprobase/v1/manifest'), manifestSchema, 'the manifest');
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
  const adapter: StateAdapter = {
    builds: manifest.builds,
    async run(runState: CustomerState, scenario: Scenario, build: string): Promise<Outcome> {
      const outcome = await decoded(http.post('/reprobase/v1/run', { state: runState, scenario, build }), outcomeSchema, 'a run');
      return outcome as Outcome;
    },
  };
  const recordFields: RedactionPolicy['recordFields'] = manifest.recordFields;
  return ok({
    adapter,
    recordFields,
    async tenants(): Promise<readonly CapsuleTenantOption[]> {
      return (await decoded(http.get('/reprobase/v1/tenants'), tenantsSchema, 'the customer list')).tenants;
    },
    async load(tenantId: string): Promise<CapsuleCase | null> {
      const path = `/reprobase/v1/tenants/${encodeURIComponent(tenantId)}/case`;
      const response = await http.get(path);
      if (!response.ok && /\b404\b/.test(response.error)) return null;
      const body = await decoded(Promise.resolve(response), caseSchema, 'the case');
      const failing = state(body.failing, 'failing');
      const baseline = state(body.baseline, 'baseline');
      // Exposure is optional: an export without a population just gets none counted.
      const population = await http.get('/reprobase/v1/population');
      const states = population.ok ? decodeValue(populationSchema, population.value) : null;
      const others = states?.ok === true ? states.value.states.flatMap((raw) => (parseCustomerState(raw).ok ? [state(raw, 'population')] : [])) : [];
      return { failing, baseline, population: () => others, scenario: body.scenario as Scenario, build: body.build };
    },
  });
}

/** Stands in when the source cannot be reached: every use says so. */
export function unavailableSource(message: string): CapsuleSource {
  const fail = (): never => {
    throw new SourceUnavailable(message);
  };
  return {
    adapter: { builds: [], run: async () => fail() },
    recordFields: {},
    tenants: async () => fail(),
    load: async () => fail(),
  };
}
