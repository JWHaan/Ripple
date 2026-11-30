# Ripple — the teams your change affects must agree before it merges

Ripple runs on Bitbucket Cloud pull requests. A repository declares in `ripple.yml` which Jira
spaces depend on it. When a pull request changes something sensitive, Ripple resolves who owns
those spaces through the **Atlassian Teamwork Graph** and blocks the merge with a native Bitbucket
merge check until the owners have signed **that exact commit**, in Bitbucket or in Jira. The only
other way through is a Jira override approved by a designated risk officer, never by an author.

Typo fixes, docs and tests pass silently, unless `ripple.yml` names their path.

Built on Atlassian Forge for **Codegeist 2026** (Apps for Software Teams · Teamwork Graph).

> **For judge evaluation, use the pre-configured sandbox at one-atlas-hfre (Jira + Bitbucket) where downstream rosters and permissions are live.**

---

## How it works

Ripple is **two Forge apps** in one monorepo. Forge does not allow Bitbucket workspace
scopes and Jira / Teamwork Graph site scopes in the same manifest (`forge deploy` fails with
*"Workspace scopes can not be used with site scopes"*), so the work is split along that line:

| App | Installed on | Does | Scopes |
|---|---|---|---|
| **Ripple Gate** (`apps/gate`) | Bitbucket workspace | Diff classification (D1–D6), `ripple.yml` resolution, PR panel, merge check, gate state | `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app` |
| **Ripple Brain** (`apps/brain`) | Jira site | Jira space lookup, Teamwork Graph ownership + rosters, Forge LLM narrative, sign-off eligibility, risk tickets | `read:graph:project:jira`, `read:graph:team:atlassian`, `read:graph:user:atlassian` (impersonation), `read:jira-work`, `write:jira-work`, `storage:app` |

```mermaid
sequenceDiagram
  autonumber
  participant BB as Bitbucket PR
  participant G as Ripple Gate
  participant B as Ripple Brain
  participant TWG as Teamwork Graph
  participant J as Jira
  BB->>G: avi:bitbucket:created/updated:pullrequest
  G->>G: fetch diff, run D1–D6 (deterministic)
  G->>G: read ripple.yml (destination branch first)
  G->>B: POST /v1/analyze (HMAC-signed, diff summary only)
  B->>J: resolve each downstream space (key → id, lead)
  B->>TWG: asUser(PR author): atlassianTeamsBySpace → atlassianTeamMembers
  B->>B: Forge LLM explains impact (validated, never decides)
  B->>G: POST /v1/verdict (owners + sign-off rosters)
  BB->>G: merge check (on-code-pushed / on-reviewer-status-changed / on-merge)
  G-->>BB: PASS / FAIL from the stored record
```

### The deterministic core

- **The merge decision is a lookup table**, `MERGE_OUTCOME` in
  [`apps/gate/src/types.ts`](apps/gate/src/types.ts). It never reads LLM output.
- **The merge check decides from the stored record for the current commit.** A decided commit
  needs no call to Brain. An unseen, stale or retryable one is evaluated on the spot, which can
  send Brain an analysis request; a sensitive change in a declared repository then stays `ANALYSIS_PENDING` or
  `ANALYSIS_FAILED` → FAIL until a verdict is stored, so trigger lag or a slow LLM cannot let it through.
- **Everything is keyed by the full 40-character head SHA.** A new push invalidates
  sign-offs and accepted risk for gating; the audit log is append-only. Each head is also bound
  to the destination branch it was analysed against: retargeting the PR blocks until a new commit.
- **The LLM only explains.** Forge LLMs (Claude, Atlassian-hosted) write the impact
  narrative; [`narrative.ts`](apps/brain/src/narrative.ts) drops any claim about a space
  Brain did not resolve. Nothing it says changes who must sign off.

| Gate state | Merge | Meaning |
|---|---|---|
| `NO_SENSITIVE_SURFACE` | PASS | No D1–D6 finding; nothing leaves Gate |
| `NOT_IN_CATALOG` | PASS | Sensitive diff, but the repo declares no `ripple.yml` (advisory) |
| `ANALYSIS_PENDING` | FAIL | Brain hasn't returned a verdict for this head SHA |
| `ANALYSIS_FAILED` | FAIL | Analysis failed after retries (fail-closed) |
| `SIGNOFF_REQUIRED` | FAIL | Downstream owners still have to sign |
| `CLEARED` | PASS | Every required space signed off on this commit |
| `RISK_ACCEPTED` | PASS | A risk officer approved the override ticket for this commit |

## Detection rules (D1–D6)

Stage 1 runs in Gate with no network, no LLM and no randomness
([`noise-gate.ts`](apps/gate/src/noise-gate.ts)). Tests, fixtures, docs, lockfiles, images
and comment-only changes are ignored, except that API contract files count even under `docs/`,
`spec/` or `examples/`. A rename is judged by both its old and new path.

| Rule | Surface | Method | Severity |
|---|---|---|---|
| **D0** ripple-config / unread-diff | Root `ripple.yml`; any diff over 2 MB (the unread part counts as sensitive) | path / size | CRITICAL |
| **D1** schema-migration | `migrations/`, `db/migrate/`, `alembic/versions/`, Flyway/Liquibase, `schema.prisma`, `*.sql` | path | HIGH |
| **D2** api-contract | OpenAPI/Swagger specs, `*.graphql`, `*.gql`, `*.proto`, `*.avsc`, `*.thrift` | path | HIGH |
| **D3** auth-token | `auth/`, `oauth/`, `session/`, `token/`, `jwt/`, `security/`, `identity/` … | path | HIGH |
| **D4** config-contract | `.env.example`/`.sample`/`.template`, `config/*.json\|yaml\|toml`, Helm `values*.yaml` | path | MEDIUM |
| **D5** shared-library | `shared/`, `common/`, `sdk/`, `contracts/`, `idl/`, package `index` entry points | path | MEDIUM |
| **D6a** destructive-sql | Added `DROP`, `TRUNCATE`, `RENAME`, `ALTER TABLE … DROP/RENAME/ALTER COLUMN` | content | CRITICAL |
| **D6b** contract-element-removed | OpenAPI path, protobuf rpc/field or GraphQL field removed and not re-added | content | CRITICAL |
| **D6c** token-shape | JWT sign/verify, claims, `expiresIn`, access/refresh tokens, audience/issuer, cookies, signing keys | content | HIGH |

One finding is kept per (file, surface), the most severe. Excerpts sent to Brain have
secret-looking assignments redacted.

## Teamwork Graph integration

Ripple uses the Teamwork Graph to answer *who owns this downstream space and who may
sign for it*. All calls are in [`apps/brain/src/forge/team-graph.ts`](apps/brain/src/forge/team-graph.ts).

- **User-only access, by design.** Teamwork Graph has no app-level access, so Brain's
  queue consumer calls `api.asUser(prAuthorAccountId).requestTeamworkGraph(query, variables)`.
  The graph scopes are declared with `allowImpersonation: true`, and ownership respects
  what the PR author is allowed to see.
- **Curated queries** (operation names follow the required `company_operation` form):

  | Operation | Curated query | Input | Used for |
  |---|---|---|---|
  | `ripple_teamsBySpace` | `atlassianTeamsBySpace` | space ARI `ari:cloud:jira:{cloudId}:project/{id}` | Teams that own a downstream Jira space |
  | `ripple_userInTeams` | `atlassianUserInTeams` | `ari:cloud:identity::user/{accountId}` | Fallback: the project lead's team |
  | `ripple_teamMembers` | `atlassianTeamMembers` | team ARI | The sign-off roster |

- **Tiered ownership** ([`ownership.ts`](apps/brain/src/ownership.ts)), deterministic:
  1. `SPACE_TEAM` — teams linked to the space in the graph
  2. `LEAD_TEAM` — no linked team → the Jira project lead's team (inferred)
  3. `LEAD_ONLY` — no team → the project lead alone
  4. `UNRESOLVED` — no lead either

  The roster is the project lead plus the owning teams' members, read across every result
  page (up to 10 teams and 100 people). Because a missing graph scope returns *empty* data
  rather than an error, the roster is `VERIFIED` only if every graph read succeeded and every
  owning team returned members. Otherwise it is `DEGRADED`: only the project lead may sign.

## Dependencies as code: `ripple.yml`

Each service repository declares its Jira space and the spaces downstream of it, at the
repository root:

```yaml
service:
  id: auth-service
  jiraSpaceKey: PLAT
downstream:
  - SECOPS                                             # any sensitive change, one approval
  - { space: MOB, approvals: 2, paths: ['api/**'] }    # only these paths, two different people
```

A space without `paths` is affected by any detected surface. A space with `paths` is affected by
any change under them, docs and tests included. An edit to `ripple.yml`, or a diff too large to
read in full, affects every space. Globs support `*`, `**` and `?`; unknown keys, forms that could
never match and conflicting duplicates make the file invalid, which blocks.

Gate reads it from the PR's **destination branch** first, so a PR cannot shrink its own
blast radius by editing the file. The PR head is used only when the destination has no
declaration yet. An invalid file fails closed, except for a PR whose only sensitive change is
`ripple.yml` itself, so a broken file can be repaired. Editing `ripple.yml` is itself a finding and
needs sign-off from the owners the destination branch currently names.

## Consent rules

Enforced by Brain ([`decisions.ts`](apps/brain/src/decisions.ts),
[`override.ts`](apps/brain/src/override.ts)) and re-verified by Gate at every merge check:

- **Nobody signs their own change.** The author and everyone who wrote or co-authored a commit is
  excluded, by account id, or by name where Git records only a name.
- **Only verified owners sign.** If ownership cannot be verified, nobody can, the project lead
  included: the merge fails with `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER`.
- **Sign-offs bind to one commit.** Any push voids them, and any override.
- **Overrides need a risk officer.** The author or service lead can only *request* one, with a
  justification; this files a Jira ticket. The gate opens when an account on the risk officer list
  moves that ticket to the configured status. An officer who requested it, or who worked on the
  change, is refused.
- **Consent tasks.** Each affected space gets one Jira task per pull request, with an impact card
  and **Approve & Sign**. It follows the same rules as the Bitbucket panel.

## Security

- **Pairing.** A Jira admin generates a single-use connection string (valid 15 minutes, five
  guesses in total) and it is pasted once into Bitbucket. Both apps prove they hold the new secret
  before either becomes active. Each workspace gets its own secret, in Forge secret storage. An
  active pairing can be released only from Jira, so nobody in Bitbucket can re-point the gate.
- **Every request is signed** with HMAC-SHA256 ([`signing.ts`](packages/contracts/src/signing.ts)),
  timestamped, and bound to the paired workspace. Redeeming a code is the one unsigned route.
- **Attestations** ([`attest.ts`](packages/contracts/src/attest.ts)). Verdicts, sign-offs and
  overrides carry an HMAC that Gate checks on receipt and again at every merge check, so editing a
  stored record blocks the merge. They show that the paired Jira app recorded the decision. They
  are not personal signatures: nobody holds a private key, and either app could compute one.
- **Audit events** are HMAC-sealed and written once. Editing one is detectable; Forge storage
  cannot prevent or prove a deletion.
- **Data minimisation:** only a diff summary (findings with short, redacted excerpts)
  crosses to Brain, never the raw diff.
- **Payloads are schema-decoded** on both sides ([`schemas.ts`](packages/contracts/src/schemas.ts)),
  and identifiers are branded types created only through `parse*` helpers.
- **Egress:** the only outbound call from either app is to the other app's Forge web
  trigger (`*.webtrigger.atlassian.app`). Everything runs on Atlassian infrastructure,
  but this app-to-app call counts as egress, so Ripple does not claim the *Runs on
  Atlassian* badge.

## Evaluating Ripple

The sandbox at **one-atlas-hfre** has both apps installed, the demo repository
`ripple-demo-service` with a `ripple.yml`, downstream Jira spaces with linked teams, and
"Ripple blast-radius gate" configured as a required merge check.

1. In Bitbucket workspace `one-atlas-hfre`, open a PR on `ripple-demo-service` that
   changes token handling (for example under `auth/`). The PR panel **Ripple — blast
   radius** shows the analysis as pending, and the merge check fails.
2. Within a minute or two the panel shows the downstream spaces, the owning teams, how
   ownership was resolved (`SPACE_TEAM` / `LEAD_TEAM` / `LEAD_ONLY`), who may sign, and
   the LLM impact narrative.
3. As a member of a downstream roster, click **Sign off** in the panel, or **Approve & Sign** on the
   consent task in Jira. Once every space has its approvals, the merge check passes.
4. Alternatively, as the author, choose **Request override**. The merge stays blocked until a risk
   officer moves the Jira ticket to the configured status.
5. Push another commit: sign-offs reset for the new head SHA.
6. Negative control: a PR that only edits a README passes silently with no panel content.

**Limitations to keep in mind**

- Blocking requires the check to be marked **Required**, which is a Bitbucket Premium
  feature. On other plans the check runs and reports but does not block.
- Overrides need a risk project, a status and at least one risk officer on the Ripple admin page.
  Until then nobody can override.
- Pull requests with more than 500 commits are blocked: their authors cannot all be checked.
- Re-pairing makes a new secret, so commits decided earlier must be pushed again.
- Teamwork Graph is in Preview, and newly linked teams can take a few minutes to appear.

## Repository layout

```
apps/gate/         Bitbucket workspace app (merge check, PR panel in Svelte 5, web trigger)
apps/brain/        Jira site app (web trigger, analysis queue consumer, Forge LLM)
packages/contracts Wire contract v1, schemas, branded ids, Result, HMAC signing
tests/             Cross-app contract tests
scripts/           Bundling, scope-boundary check, signed smoke request
```

Logic depends on the interfaces in `apps/*/src/ports.ts`; only `apps/*/src/forge/` imports
`@forge/*`, and tests use the fakes in `apps/*/src/testing/fakes.ts`.

## Development

Requires Node 24 for the toolchain and Node 22 (via nvm) for the Forge CLI.

```bash
npm install
npm run verify   # build contracts, typecheck, tests, no-any check, scope-boundary check, bundle
```

Deploy (Forge uploads `dist/` as-is, so always bundle first):

```bash
npm run bundle
cd apps/brain && npx forge deploy -e development --non-interactive
cd apps/gate && npx forge deploy -e development --non-interactive
```

Install both apps, then pair them:

1. **Jira** → Apps → Ripple → **Generate pairing code**, and copy the connection string.
2. **Bitbucket** → Workspace settings → Ripple → paste it → **Pair**. It shows
   *Pairing Status: ACTIVE & VERIFIED*.
3. **Jira** → Ripple: set the risk project, override status and risk officers.

`RIPPLE_LLM_MODEL` (Brain, optional) picks the Forge LLM model. No other variable is used; the old
`RIPPLE_*_API_URL` and `RIPPLE_SIGNING_KEY*` variables can be unset.

After installing Gate, a workspace admin enables **Custom merge checks** and marks
**Ripple blast-radius gate** as Required.

## License

[MIT](LICENSE)
