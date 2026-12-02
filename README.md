# Ripple

A commit-bound downstream consent protocol for multi-service repositories. Ripple blocks
Bitbucket merges when cross-boundary interface contracts change without cryptographic
attestation from affected downstream owners.

A repository declares in `ripple.yml` which Jira spaces depend on it. When a pull request changes
something sensitive, Ripple resolves who owns those spaces through the **Atlassian Teamwork Graph**
and fails a native Bitbucket merge check until the owners have signed **that exact commit**, in
Bitbucket or in Jira. The only other way through is a Jira override approved by a designated risk
officer, never by an author. Typo fixes, docs and tests pass silently, unless `ripple.yml` names
their path.

## Sandbox access

Evaluate Ripple in the pre-configured sandbox at **one-atlas-hfre** (Jira + Bitbucket), where
downstream rosters and permissions are live. Both apps are installed, the demo repository
`ripple-demo-service` has a `ripple.yml`, the downstream Jira spaces have linked teams, and
"Ripple blast-radius gate" is configured as a required merge check.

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

## Invariants

Each row is a property the merge decision depends on. If it does not hold, the gate is wrong.

| Invariant | Enforcement Mechanism | Verification Site |
|---|---|---|
| **Deterministic lookup gating.** Zero LLM in the gate path. | The merge decision is the lookup table `MERGE_OUTCOME`, applied to the stored record for the current commit. It never reads LLM output. The Forge LLM only writes the impact narrative, and any claim it makes about a space Brain did not resolve is dropped. | [`apps/gate/src/types.ts`](apps/gate/src/types.ts), [`apps/gate/src/merge-check.ts`](apps/gate/src/merge-check.ts), [`apps/brain/src/narrative.ts`](apps/brain/src/narrative.ts) |
| **40-char HEAD SHA binding.** | Records, sign-offs and overrides are keyed by the full 40-character head SHA. Each head is also bound to the destination branch it was analysed against: retargeting the PR blocks until a new commit. | [`packages/contracts/src/ids.ts`](packages/contracts/src/ids.ts), [`apps/gate/src/intake.ts`](apps/gate/src/intake.ts) |
| **Destination-branch `ripple.yml` priority.** | Gate reads `ripple.yml` from the PR's destination branch first, so a PR cannot shrink its own blast radius. The PR head is used only when the destination has no declaration yet. | [`apps/gate/src/ripple-yml.ts`](apps/gate/src/ripple-yml.ts) |
| **Self-signing prohibition.** | The author and everyone who wrote or co-authored a commit is excluded, by account id, or by name where Git records only a name. Re-verified at every merge check. | [`apps/gate/src/contributors.ts`](apps/gate/src/contributors.ts), [`apps/brain/src/decisions.ts`](apps/brain/src/decisions.ts) |
| **Commit-bound HMAC invalidation.** | Verdicts, sign-offs and overrides carry an HMAC over the commit they are for. Gate checks it on receipt and again at every merge check. A push leaves them behind; an edited record fails with `BLOCKED: ATTESTATION_INVALID`. | [`packages/contracts/src/attest.ts`](packages/contracts/src/attest.ts), [`apps/gate/src/merge-check.ts`](apps/gate/src/merge-check.ts) |
| **Unverifiable owner fails closed.** | A space whose roster is not `VERIFIED` cannot be signed. The merge fails with `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER`. | [`apps/brain/src/eligibility.ts`](apps/brain/src/eligibility.ts), [`apps/gate/src/merge-check.ts`](apps/gate/src/merge-check.ts) |
| **Agent signature ban.** | No agent tool signs, approves or overrides, and nothing a tool writes is read by the merge check. The person an agent petitions for is barred from signing or overriding that commit. | [`apps/brain/src/mcp/tools.ts`](apps/brain/src/mcp/tools.ts), [`apps/brain/src/mcp/petition.ts`](apps/brain/src/mcp/petition.ts) |
| **Sealed append-only audit events.** | Audit events are HMAC-sealed and written once. Editing one is detectable. | [`apps/gate/src/seals.ts`](apps/gate/src/seals.ts), [`apps/brain/src/audit.ts`](apps/brain/src/audit.ts) |

## Gate states

| Gate state | Merge | Meaning |
|---|---|---|
| `NO_SENSITIVE_SURFACE` | PASS | No D1–D6 finding; nothing leaves Gate |
| `NOT_IN_CATALOG` | PASS | Sensitive diff, but the repo declares no `ripple.yml` (advisory) |
| `ANALYSIS_PENDING` | FAIL | Brain hasn't returned a verdict for this head SHA |
| `ANALYSIS_FAILED` | FAIL | Analysis failed after retries (fail-closed) |
| `SIGNOFF_REQUIRED` | FAIL | Downstream owners still have to sign |
| `CLEARED` | PASS | Every required space signed off on this commit |
| `RISK_ACCEPTED` | PASS | A risk officer approved the override ticket for this commit |

A decided commit needs no call to Brain. An unseen, stale or retryable one is evaluated on the
spot; a sensitive change in a declared repository then stays `ANALYSIS_PENDING` or
`ANALYSIS_FAILED` → FAIL until a verdict is stored, so trigger lag or a slow LLM cannot let it
through.

## Trace

One pull request on `ripple-demo-service`, from first push to a 1-byte amendment. The merge check
lines are the messages Gate returns to Bitbucket
([`merge-check.ts`](apps/gate/src/merge-check.ts)); the `#` comments name the gate state. The
SHAs and team names are illustrative, not captured from a run.

```
$ git diff --stat origin/main...HEAD
 auth/token.ts | 4 ++--
 1 file changed, 2 insertions(+), 2 deletions(-)

$ git rev-parse HEAD
3760968f0c1e5b2a9d4f7e8a6b3c1d0e9f8a7b6c

# merge check "Ripple blast-radius gate" @ 3760968f        state: SIGNOFF_REQUIRED
[FAILED] Sign-off required from: SECOPS (Security Operations), MOB (Mobile) [0 of 2]. Alternatively, request a risk override in the Ripple panel; a risk officer must approve it.

# SECOPS: 1 sign-off, MOB: 2 sign-offs, each an HMAC attestation bound to 3760968f…
# merge check "Ripple blast-radius gate" @ 3760968f        state: CLEARED
[PASSED] Every downstream space has signed off on this commit.

$ printf ' ' >> auth/token.ts && git commit -qa --amend --no-edit && git push -qf
$ git rev-parse HEAD
b41e07d2a95c3f816e0d4b7a2c9e5f1d3a8b6c04

# merge check "Ripple blast-radius gate" @ b41e07d2        state: ANALYSIS_PENDING
[FAILED] Blast-radius analysis for the current commit is in progress. Re-run this check shortly.

# HEAD changed: the three attestations name 3760968f, so none counts for b41e07d2
# merge check "Ripple blast-radius gate" @ b41e07d2        state: SIGNOFF_REQUIRED
[FAILED] Sign-off required from: SECOPS (Security Operations), MOB (Mobile) [0 of 2]. Alternatively, request a risk override in the Ripple panel; a risk officer must approve it.
```

## Detection rules

Stage 1 runs in Gate with no network, no LLM and no randomness
([`noise-gate.ts`](apps/gate/src/noise-gate.ts)). Tests, fixtures, docs, lockfiles, images
and comment-only changes are ignored, except that API contract files count even under `docs/`,
`spec/` or `examples/`. A rename is judged by both its old and new path. One finding is kept per
(file, surface), the most severe. Excerpts sent to Brain have secret-looking assignments redacted.

| Group | Rules | Detects | Highest severity |
|---|---|---|---|
| Config | D0, D4 | `ripple.yml` itself, diffs over 2 MB, config contracts | CRITICAL |
| Contracts / Schemas | D1, D2 | Schema migrations, API contract files | HIGH |
| Auth | D3, D6c | Auth paths, token shape | HIGH |
| Shared Libs | D5 | Shared libraries and package entry points | MEDIUM |
| Content | D6a, D6b | Destructive SQL, removed contract elements | CRITICAL |

<details>
<summary>Full D0–D6c specification</summary>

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

</details>

## Architecture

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

An invalid file fails closed, except for a PR whose only sensitive change is `ripple.yml` itself,
so a broken file can be repaired. Editing `ripple.yml` is itself a finding and needs sign-off from
the owners the destination branch currently names.

## Consent rules

Enforced by Brain ([`decisions.ts`](apps/brain/src/decisions.ts),
[`override.ts`](apps/brain/src/override.ts)) and re-verified by Gate at every merge check:

- **Nobody signs their own change.** The author and everyone who wrote or co-authored a commit is
  excluded, by account id, or by name where Git records only a name.
- **Only verified owners sign.** If ownership cannot be verified, nobody can, the project lead
  included: the merge fails with `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER`
  ([`eligibility.ts`](apps/brain/src/eligibility.ts)).
- **Sign-offs bind to one commit**, and so do overrides. A push leaves them behind; they count again
  only if exactly that commit becomes the head again.
- **Overrides need a risk officer.** The author or service lead can only *request* one, with a
  justification; this files a Jira ticket. The gate opens when an account on the risk officer list
  moves that ticket to the configured status. An officer who requested it, or who worked on the
  change, is refused.
- **Consent tasks.** Each affected space gets one Jira task per pull request, with an impact card
  and **Approve & Sign**. It follows the same rules as the Bitbucket panel.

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
  owning team returned members. Otherwise it is `DEGRADED`: nobody may sign, the project lead
  included (see [Consent rules](#consent-rules)).

## Agent interface (MCP / Rovo)

Coding agents can ask Ripple what blocks a change, predict what a diff would affect, and petition
the owners of an affected space. They cannot consent: there is no tool that signs, approves or
overrides, and nothing a tool writes is read by the merge check. The same three tools are served to
MCP clients (Claude Code, Cursor, Devin) over a token-authenticated HTTP endpoint and to Atlassian
Rovo as Forge actions. **Status:** the MCP interface has not yet run on a live production Forge
site; it is tested against stand-ins for Forge, Jira and Bitbucket, and the endpoint against the
official MCP client.

| Tool | Reads or asks | What it returns |
|---|---|---|
| `ripple_get_blocking_policies` | reads | The head commit, `PASSED` / `BLOCKED` / `NEEDS_RISK_OFFICER`, and per blocking space: team, files, signatures so far, and who may still sign |
| `ripple_simulate_impact` | reads | What a diff would trigger against the main branch, before anything is pushed. Same classifier as the real gate; stores nothing |
| `ripple_petition_consent` | asks | Posts the agent's justification on that space's Jira consent card, tags the people who may sign, and answers `PENDING_HUMAN_REVIEW`. Never anything more |

The full specification (the agent loop, the canonical `git diff` command, error codes, limits,
connecting a client, and the Rovo agent) is in [`docs/agents.md`](docs/agents.md).

## Security

- **Pairing.** A Jira admin generates a single-use connection string (valid 15 minutes, five
  guesses in total) and it is pasted once into Bitbucket. Both apps prove they hold the new secret
  before either becomes active. Each workspace gets its own secret, in Forge secret storage. An
  active pairing can be released only from Jira, so nobody in Bitbucket can re-point the gate.
- **Every request is signed** with HMAC-SHA256 ([`signing.ts`](packages/contracts/src/signing.ts)),
  timestamped, and bound to the paired workspace. Redeeming a code is the one unsigned route
  between the apps; the MCP endpoint is separate, has its own URL, and takes only agent tokens.
- **Attestations** ([`attest.ts`](packages/contracts/src/attest.ts)). Verdicts, sign-offs and
  overrides carry an HMAC that Gate checks on receipt and again at every merge check, so editing a
  stored record blocks the merge. They show that the paired Jira app recorded the decision.
- **Audit events** are HMAC-sealed and written once.
- **Data minimisation:** only a diff summary (findings with short, redacted excerpts)
  crosses to Brain, never the raw diff.
- **Payloads are schema-decoded** on both sides ([`schemas.ts`](packages/contracts/src/schemas.ts)),
  and identifiers are branded types created only through `parse*` helpers.
- **Egress:** the only outbound call from either app is to the other app's Forge web
  trigger (`*.webtrigger.atlassian.app`).

## Failure modes & boundaries

What Ripple does not do, and where it can be wrong.

**Enforcement**

- Blocking requires the check to be marked **Required**, which is a Bitbucket Premium
  feature. On other plans the check runs and reports but does not block.
- Pull requests with more than 500 commits are blocked: their authors cannot all be checked.
- What is classified is the diff from the merge base to the head, as Bitbucket shows it. In two kinds
  of history that is not all that a merge brings in: when the branch and its destination have more
  than one merge base, and when a merge commit on the branch undoes a change that a *rebase* merge
  strategy would replay. Until Ripple checks for them, allow squash or merge commits only, and look
  twice at a branch that merged its destination and resolved conflicts in `ripple.yml`.
- A decision is for a commit and its destination *branch*. Owners declared on that branch afterwards
  are not asked about a commit already decided: after changing `ripple.yml`, push to the pull
  requests that should follow it.

**Configuration**

- Overrides need a risk project, a status and at least one risk officer on the Ripple admin page.
  Until then nobody can override.
- Re-pairing makes a new secret, so commits decided earlier must be pushed again.

**Cryptography and audit**

- Attestations are not personal signatures: nobody holds a private key, and either app could
  compute one.
- Editing an audit event is detectable; Forge storage cannot prevent or prove a deletion.

**Platform**

- Teamwork Graph is in Preview, and newly linked teams can take a few minutes to appear.
- The MCP interface has not yet run on a live production Forge site. Agent-specific limits
  (20 petitions per pull request and space, 30 calls a minute, tokens of up to 90 days, `rovo:mcp`
  in Preview) are in [`docs/agents.md`](docs/agents.md#know-before-you-rely-on-it).

## Repository layout

```
apps/gate/         Bitbucket workspace app (merge check, PR panel in Svelte 5, web trigger)
apps/brain/        Jira site app (web trigger, analysis queue consumer, Forge LLM, MCP tools)
packages/contracts Wire contract v1, schemas, branded ids, Result, HMAC signing
tests/             Cross-app and MCP end-to-end tests
scripts/           Bundling, scope-boundary check, signed smoke request
docs/              Agent interface specification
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

---

Built on Atlassian Forge for **Codegeist 2026** (Apps for Software Teams · Teamwork Graph).
Everything runs on Atlassian infrastructure, but the app-to-app web trigger call counts as egress,
so Ripple does not claim the *Runs on Atlassian* badge.

[MIT](LICENSE)
