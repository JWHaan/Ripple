# Reprobase, on Ripple

![Forge production](https://img.shields.io/badge/Forge%20production-Brain%202.3.0%20%C2%B7%20Gate%203.0.0-0052CC)
![Unit tests](https://img.shields.io/badge/unit%20tests-873%2F873%20passing-2EA44F)
![Verification battery](https://img.shields.io/badge/verification%20battery-184%2F184%20passing-2EA44F)
![Adversarial stress](https://img.shields.io/badge/adversarial%20stress-128%2F128%20passing-2EA44F)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

> **Agents decide what; deterministic code decides whether.**

**Reprobase** turns a bug that only one customer hits into a **capsule**: the few conditions in their
setup that cause it, proven and hashed on the Jira issue. Pin the capsule in a Bitbucket repository
and no pull request can merge until it passes, so a fix that doesn't really fix the bug stays
blocked. On 14 Dec this ran on real Bitbucket pull requests: the wrong fix was blocked and named
the customer's issue, the right fix could merge, and a pull request that faked its own pipeline
result was blocked ([docs/reprobase-gate.md](docs/reprobase-gate.md)).

Reprobase is built on Ripple's two Forge apps: **Ripple Brain** (Jira) and **Ripple Gate**
(Bitbucket). Ripple is a commit-bound downstream consent protocol for Atlassian Cloud. When a pull
request changes a cross-boundary contract (auth, schemas, API specs, shared libraries), a required
Bitbucket merge check fails until the owners of every affected downstream Jira space have signed
**that exact commit**. Coding agents can query and petition through MCP, but they cannot consent.
No LLM output is read on the merge path.

| | |
|---|---|
| **Judging Reprobase** | [Jira only, about 3 minutes](INSTALL.md#reprobase-jira-only-about-3-minutes): install Ripple Brain, open **Apps → Reprobase Demo Lab**, break the store. The production install links have included Reprobase since 17 Dec; the [sandbox](#sandbox-access) has it set up already |
| **Judge quickstart** | [INSTALL.md](INSTALL.md): two installs, one pairing paste, one test pull request |
| **Run the whole demo locally** | Node 24, then `npm ci && npm run demo`. Walkthrough in [docs/run-the-demo.md](docs/run-the-demo.md): Demo Lab, engineer roles, the sign-off board, dev tunnels, what is done and what is not |
| **Install Ripple Brain (Jira)** | [Production install link](https://developer.atlassian.com/console/install/439e8084-83f3-4a9c-ac2f-fd37ade55231?signature=AYABeFhS2%2Fy24SMLkwPoaIUpb0oAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBa93wtjQe6H6uiOjcm3e1GwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDFEiwjqnVtsWc15pNgIBEIA7Pii3gqtsikamIQvcjdyXZ74rMUEZjPG1ZD6TcV0Qo5MGEMq8bXmoT5bkl%2Fd0n61n6QfVySDMvlcZq%2FcAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGo7XOXSGS2eiEzlZM88nH0AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMTJOi29D0nrFUQOOHAgEQgDvfbZLiULzDG1qVvb4Ef5PRQxRatv8VP8cegh0UAHlopLZk2Ah34zNTT5GJ4ms48tR8y6QoHvBYrIiYdAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEARYwfjfl4LxcXljzr5ABGJMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAwwQ5aph5deU7akEgECARCAO1Th9wJPmL7k1VCJxXkUm56iGo%2Fx1NZTIYoT%2BU%2FJ8RWqZU1offIaFSw6VVQYncLlyfRWpIh5MNrNbb3oAgAAAAAMAAAQAAAAAAAAAAAAAAAAAD2uoCBzjWW04brlQ%2BMYXwT%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKjZufjgaqJVb3Embvh%2FpNxT7zqtScQz9gQOyPLt6dJ6QALxO86Ucy9gJp3YIhp5q7d573OJBlJQFUJhJ7DUd5%2FJ60%3D&product=jira) |
| **Install Ripple Gate (Bitbucket)** | [Production install link](https://developer.atlassian.com/console/install/0714660c-88e4-4b45-970c-3d0e586e0e16?signature=AYABeH%2B4zdN3x5NrUOZLPSt%2BJuMAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBmaMTupMMXtMzCWS6kw730wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDEF9vKfcU8YZauVMMAIBEIA7EaJ7W%2B%2FF6EH0HjWc5i2HaNoC9XKrGkiZzWwHykWOxc7adKReaMf8LqZr3aWJmAXLMcgecs86rsjtH98AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH3YyiRNYRujcEt26C%2FGxC0AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMr72fyjPO1oCRfhcrAgEQgDt4KeiaBBNX9cRUpGzU%2BKejI6Wjhom3fAkmVJw1ryaj3zin7YwSSxWgla%2BO62oMM%2BZ13N2jwHCiRK9F7gAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAQn0AHBdmnxVOPR0UrSZqncAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz6qx7JagK75uOuVk4CARCAOz8q2qTMhx8MUcxAQUXzs7uyWhThXMZgiz%2BewYU72teZladAbd%2FgGjQ5n4AmnZo7c7Jswrny0yha%2B36VAgAAAAAMAAAQAAAAAAAAAAAAAAAAALye88aITVHww53MwnpKyKf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJjn1HJdkA8U1NHivbK8WoaJ3IWbacd629TN2OIxXb7cnZRJTyr57yYiFxXHeDGO%2BUsAWL%2F38qAxCKj7s9lA4cOZts%3D&product=bitbucket) |
| **Agent interface** | [docs/agents.md](docs/agents.md) |
| **Adversarial test battery** | [tests/verification/README.md](tests/verification/README.md) |

Test counts are from `npm run verify` at the commit this README was last changed in.

## Reprobase: one customer's bug, reproduced and kept fixed

A bug that only one customer hits usually comes from their hidden setup: a flag, a plan, a setting
nobody else has. Support can't reproduce it, so engineering can't fix it. Reprobase is part of
Ripple Brain and turns that customer into evidence:

1. **Capture.** It exports the customer's state as a list of conditions (settings, flags, roles,
   integrations, and the triggers of the failing run), removes secrets and personal data, and diffs
   it against a healthy customer on the same plan.
2. **Shrink.** It replays the failing scenario on subsets of those differences (delta debugging) until
   only the conditions that cause the failure are left, usually 3 out of 15 to 45.
3. **Prove.** Removing any one of those conditions makes the bug go away, and the minimal state fails
   3 times out of 3. The panel shows this as a proof matrix, and counts how many other customers
   share the same hidden setup.
4. **Keep.** The result is a **capsule** on the Jira issue: the minimal conditions, the scenario, the
   failure signature, the proof and a SHA-256 content hash. Editing any field breaks the hash. A
   capsule replays on any build, so a fix is proven when the capsule passes on it.
5. **Gate.** Ripple Gate can pin capsules in `.reprobase/capsules.json`. A pull request can't merge
   until each pinned capsule passes in its Bitbucket Pipelines run, and a pull request that edits the
   pipeline or `.reprobase/` is blocked (`D7.capsule-harness`). See
   [docs/reprobase-gate.md](docs/reprobase-gate.md).

**Try it in Jira** ([about 3 minutes](INSTALL.md#reprobase-jira-only-about-3-minutes)): open
**Apps → Reprobase Demo Lab** and break **Ledgerly Pay**, a simulated checkout with 200 seeded
customers. A failed payment is escalated to a Jira issue linked to that customer, with the
differences listed and personal data already removed. Press **Reproduce** on the issue and watch
the differences shrink to the few that matter, then rerun the capsule on 1.5 and ship the fix.

What it promises:

- **No AI model decides anything.** Capture, shrink, proof, exposure and the merge decision are
  deterministic code. Reprobase never uses the Forge LLM or the Teamwork Graph, and the panel works
  without Rovo.
- **Raw customer state stays inside the function that redacts it.** Capsules, Jira issues and logs
  only ever see redacted state. Tenant ids are replaced with pseudonyms, and labels that would leak a
  value are rewritten.
- **Triggers are marked "simulated".** A wifi drop or a double click is a deterministic simulation.
  Reprobase doesn't claim to reproduce real network races.
- **Agents can read and rerun, never decide.** `reprobase_get_capsule`, `reprobase_list_capsules`
  and `reprobase_rerun_capsule` (MCP and Rovo) take no condition, proof or outcome as input.

Status: Reprobase runs on the Forge development environment of the team's sandbox. The full Jira
loop passed there on 11 Dec, and the merge gate on real Bitbucket pull requests on 14 Dec.
Production has carried Reprobase since 17 Dec (Brain 2.3.0, Gate 3.0.0), so the install links
include it. Open items are
in [docs/platform-checks.md](docs/platform-checks.md). The format a real product would export is in
[docs/state-format.md](docs/state-format.md).

## Sandbox access

Nothing to install: evaluate everything in the pre-configured sandbox at **one-atlas-hfre** (Jira +
Bitbucket), where both apps run the Reprobase builds (Forge development environment). The judge
login is in the Devpost testing instructions; it is never published here.

### Reprobase in the sandbox (about 3 minutes)

Short on time? Open **SALES-34**: a finished capsule, already reproduced (3 of 17 differences) and
Fixed on build 1.5. To run it yourself:

1. In Jira, open **Apps → Reprobase Demo Lab**. The project for new tickets is already picked.
2. **Break the store:** pick a customer, tick some trouble (or **Surprise me**) and press **Pay**.
   When the payment breaks, the ticket is filed in Jira by itself.
3. Open the ticket and press **Reproduce** in the Reprobase panel. The result appears after about
   15 seconds: the differences from a healthy customer shrink to the 3 that cause the bug, with the
   proof and the number of other customers exposed.
4. Press **Run on 1.4** (still fails) and **Run on 1.5** (passes, and the capsule turns Fixed).
5. In Bitbucket, open the repository `ledgerly-pay`. Its three open pull requests show the capsule
   merge gate on real pipelines: the wrong fix is blocked and names the capsule, the right fix can
   merge, and a pipeline edited to print its own pass is blocked
   ([docs/reprobase-gate.md](docs/reprobase-gate.md)).

### The Ripple sign-off gate in the sandbox

The demo repository `ripple-demo-service` has a `ripple.yml`, the downstream Jira spaces have
linked teams, and "Ripple blast-radius gate" is configured as a required merge check.

1. In Bitbucket workspace `one-atlas-hfre`, open a PR on `ripple-demo-service` that changes token
   handling (for example under `auth/`). The PR panel **Ripple — blast radius** shows the analysis
   as pending, and the merge check fails.
2. Within a minute or two the panel shows the downstream spaces, the owning teams, how ownership was
   resolved (`SPACE_TEAM` / `LEAD_TEAM` / `LEAD_ONLY`), who may sign, and the LLM impact narrative.
3. As a member of a downstream roster, click **Sign off** in the panel, or **Approve & Sign** on the
   consent task in Jira. Once every space has its approvals, the merge check passes.
4. Alternatively, as the author, choose **Request override**. The merge stays blocked until a risk
   officer moves the Jira ticket to the configured status.
5. Push another commit: sign-offs reset for the new head SHA.
6. Negative control: a PR that only edits a README passes silently with no panel content.

## 1. System architecture

Ripple is **two Forge apps** in one monorepo. Forge does not allow Bitbucket workspace scopes and
Jira / Teamwork Graph site scopes in one manifest (`forge deploy` fails with *"Workspace scopes can
not be used with site scopes"*), so the trust boundary follows the platform boundary.

```
 BITBUCKET CLOUD WORKSPACE                          JIRA CLOUD SITE
 ─────────────────────────────────────────          ─────────────────────────────────────────

 PR created / updated
        │
        ▼
 ┌─────────────────────────────────────┐            ┌─────────────────────────────────────┐
 │ RIPPLE GATE              apps/gate  │            │ RIPPLE BRAIN            apps/brain  │
 │                                     │  analyze   │                                     │
 │ fetch diff (merge base → head)      │ ─────────▶ │ resolve space: key → id, lead       │
 │ classify D0–D6c (no net, no LLM)    │ HMAC-signed│ Teamwork Graph asUser(author):      │
 │ read ripple.yml (destination first) │ summary    │   teams → members → roster          │
 │                                     │            │   VERIFIED | DEGRADED               │
 │ verify MAC + canonical form         │  verdict   │ Forge LLM → narrative (display only)│
 │ verify signer ∈ attested roster     │ ◀───────── │ attest verdict, rosters included    │
 │ store by (PR, 40-char head SHA)     │  decision  │ sign-off: live roster, author ban   │
 │                                     │ ◀───────── │ override: risk officer transition   │
 │ ┌─────────────────────────────────┐ │            │                                     │
 │ │ Forge KVS                       │ │            │ ┌─────────────────────────────────┐ │
 │ │ head pointer · verdict          │ │            │ │ MCP GATEWAY   webtrigger + /mcp │ │
 │ │ sign-off slots · overrides      │ │            │ │ Bearer agent token              │ │
 │ │ sealed audit events             │ │            │ │ get_blocking_policies   read    │ │
 │ └───────────────┬─────────────────┘ │            │ │ simulate_impact         read    │ │
 │                 │ read              │            │ │ petition_consent → Jira comment │ │
 │                 ▼                   │            │ │ no tool signs or overrides      │ │
 │ re-verify MACs + signer authority   │            │ └───────────────▲─────────────────┘ │
 │ gate state → MERGE_OUTCOME          │            └─────────────────┼───────────────────┘
 └─────────────────┬───────────────────┘                 ▲            │
                   │ PASS / FAIL                         │            │ MCP over HTTPS
                   ▼                                     │            │
 Required merge check "Ripple blast-radius gate"   humans on the   coding agent
                                                   roster: Approve
                                                   & Sign in Jira
                                                   or Bitbucket
```

| App | Installed on | Does | Scopes |
|---|---|---|---|
| **Ripple Gate** (`apps/gate`) | Bitbucket workspace | Diff classification, `ripple.yml` resolution, PR panel, merge check, gate state | `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app` |
| **Ripple Brain** (`apps/brain`) | Jira site | Space lookup, Teamwork Graph ownership and rosters, Forge LLM narrative, sign-off eligibility, risk tickets, MCP gateway | `read:graph:project:jira`, `read:graph:team:atlassian`, `read:graph:user:atlassian` (impersonation), `read:jira-work`, `write:jira-work`, `storage:app` |

Egress: the only outbound call from either app is to the other app's Forge web trigger
(`*.webtrigger.atlassian.app`). Only a diff summary (findings with short, redacted excerpts) crosses
to Brain, never the raw diff.

### Deterministic boundary classifier (D0–D6c)

Stage 1 runs in Gate ([`noise-gate.ts`](apps/gate/src/noise-gate.ts)). Tests, fixtures, docs,
lockfiles, images and comment-only changes are ignored, except that API contract files count even
under `docs/`, `spec/` or `examples/`. A rename is judged by both its old and new path. One finding
is kept per (file, surface), the most severe. Excerpts sent to Brain have secret-looking assignments
redacted.

| Rule id | Surface | Method | Severity |
|---|---|---|---|
| `D0.ripple-config` | Root `ripple.yml` | path | CRITICAL |
| `D0.unread-diff` | Any diff over 2 MB; the unread part counts as sensitive | size | CRITICAL |
| `D1.schema-migration` | `migrations/`, `db/migrate/`, `alembic/versions/`, Flyway/Liquibase, `schema.prisma`, `*.sql` | path | HIGH |
| `D2.api-contract` | OpenAPI/Swagger specs, `*.graphql`, `*.gql`, `*.proto`, `*.avsc`, `*.thrift` | path | HIGH |
| `D3.auth-token` | `auth/`, `oauth/`, `session/`, `token/`, `jwt/`, `security/`, `identity/` …, e.g. `src/auth/**` | path | HIGH |
| `D4.config-contract` | `.env.example`/`.sample`/`.template`, `config/*.json\|yaml\|toml`, Helm `values*.yaml` | path | MEDIUM |
| `D5.shared-library` | `shared/`, `common/`, `sdk/`, `contracts/`, `idl/`, package `index` entry points | path | MEDIUM |
| `D6a.destructive-sql` | Added `DROP`, `TRUNCATE`, `RENAME`, `ALTER TABLE … DROP/RENAME/ALTER COLUMN` | content | CRITICAL |
| `D6b.contract-element-removed` | OpenAPI path, protobuf rpc/field or GraphQL field removed and not re-added | content | CRITICAL |
| `D6c.token-shape` | JWT sign/verify, claims, `expiresIn`, access/refresh tokens, audience/issuer, cookies, signing keys | content | HIGH |

`ripple.yml` at the repository root maps findings to downstream Jira spaces. Gate reads it from the
PR's **destination** branch first, so a PR cannot shrink its own blast radius:

```yaml
service:
  id: auth-service
  jiraSpaceKey: PLAT
downstream:
  - SECOPS                                             # any sensitive change, one approval
  - { space: MOB, approvals: 2, paths: ['api/**'] }    # only these paths, two different people
```

A space without `paths` is affected by any finding; a space with `paths` by any change under them,
docs and tests included. An edit to `ripple.yml` or an unread diff affects every space. Unknown
keys, unmatchable globs and conflicting duplicates make the file invalid, which blocks, except for a
PR whose only sensitive change is `ripple.yml` itself, so a broken file can be repaired.

## 2. Cryptographic attestation model

### Keys

Pairing creates one 256-bit secret `K` per workspace (HKDF-SHA256 from a random seed, bound to the workspace UUID), held in Forge secret storage by both apps. A
Jira admin generates a single-use connection string (15 minutes, five guesses in total); it is
pasted once into Bitbucket, and both apps prove possession of `K` before either goes active. An
active pairing can be released only from Jira. Re-pairing rotates `K`.

### Transport

Every app-to-app request is HMAC-SHA256 signed under `K`, timestamped and bound to the paired
workspace ([`signing.ts`](packages/contracts/src/signing.ts)). Payloads are schema-decoded on both
sides ([`schemas.ts`](packages/contracts/src/schemas.ts)); identifiers are branded types created
only through `parse*` helpers.

### Attestations

Every verdict and decision Gate acts on carries a MAC
([`attest.ts`](packages/contracts/src/attest.ts)):

```
seal(label, P) = hex( HMAC-SHA256( K, "ripple/" ‖ label ‖ "/v1\n" ‖ stableJson(P) ) )

key        = { workspaceUuid, repoUuid, prId, headSha }            headSha: 40 hex chars

SIGNOFF        P = { type: "SIGNOFF", key, spaceKey, accountId, authorization, decidedAt }
RISK_ACCEPTED  P = { type: "RISK_ACCEPTED", key, accountId, acceptedAs, justification, issueKey, decidedAt }
VERDICT        P = { type: "VERDICT", verdict }   the whole verdict: findings, affected spaces,
                                                  required approvals, and each space's roster
                                                  with its VERIFIED | DEGRADED status
```

- **Domain separation.** The label (`attestation`, `audit`, `pairing`) keeps a MAC made for one
  purpose from verifying for another.
- **Canonical form (V6).** `stableJson` fixes key order. Each field has exactly one accepted
  spelling: lowercase 40-hex SHA, lowercase UUIDs, `^[A-Z][A-Z0-9_]{1,9}$` space keys, millisecond
  UTC timestamps, and free text with LF line breaks only, no control characters, no surrounding
  whitespace. The MAC itself must match `^[0-9a-f]{64}$`. A payload in any other spelling is
  refused with `INVALID_ATTESTATION_CANONICAL_FORM` (400), never normalised and then accepted, so
  one decision has exactly one MAC.
- **Constant-time comparison** (`timingSafeEqual`).
- **What it proves.** That the paired Jira app recorded this decision for this commit and nothing
  has altered it since. It is not a personal signature: nobody holds a private key, and either app
  holding `K` could compute one. Signer identity comes from the Forge invocation context.

### Fail-closed merge evaluation

The Bitbucket merge check ([`merge-check.ts`](apps/gate/src/merge-check.ts)) never calls an LLM.
It reads the stored record for the PR's current head SHA from Forge KVS, re-verifies every MAC and
every signer's authority, derives a gate state, and maps it through one constant table
([`types.ts`](apps/gate/src/types.ts)):

```ts
export const MERGE_OUTCOME = {
  NO_SENSITIVE_SURFACE: 'PASS',   // no D1–D6 finding; nothing leaves Gate
  NOT_IN_CATALOG:       'PASS',   // sensitive diff, but no ripple.yml (advisory)
  ANALYSIS_PENDING:     'FAIL',   // no verdict stored for this head SHA yet
  ANALYSIS_FAILED:      'FAIL',   // analysis failed after retries
  SIGNOFF_REQUIRED:     'FAIL',   // downstream owners still have to sign
  CLEARED:              'PASS',   // every required space signed this commit
  RISK_ACCEPTED:        'PASS',   // a risk officer approved the override for this commit
} as const satisfies Record<GateState, 'PASS' | 'FAIL'>;
```

Any integrity failure overrides the table and fails the check with a named reason:
`BLOCKED: ATTESTATION_INVALID` (a stored record was edited), `BLOCKED: ATTESTATION_SIGNER_UNAUTHORIZED`
(a validly MACed sign-off from someone off the attested roster), `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER`
(a required space's roster is not `VERIFIED`). An unseen or stale commit stays `ANALYSIS_PENDING`
until a verdict is stored, so trigger lag or a slow LLM cannot let it through.

**Live roster at merge time (V3, V8).** A record that would pass on sign-offs (`CLEARED`) is not
taken on trust. Gate sends Brain the counted signers with a fresh nonce (`POST /v1/roster-check`);
Brain resolves each space's roster live, as at sign time, and answers `MEMBER`, `REVOKED` or
`UNVERIFIABLE` per signer, sealed under `K` together with the commit key and the nonce. Gate passes
only if that answer verifies, is for this commit and this check, and lists every signer as
`MEMBER`. Everything else fails closed: `BLOCKED: SIGNER_REVOKED` (a signer has left),
`BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER` (a live roster could not be verified),
`BLOCKED: LIVE_ROSTER_UNAVAILABLE` (Brain could not be reached or refused), and
`BLOCKED: ATTESTATION_INVALID` (a forged, edited or replayed answer). The outcome is a pure function
of the stored record, `K` and Brain's sealed answer ([`liveRosterFailure`](apps/gate/src/merge-check.ts)).
Records that do not pass on sign-offs (pending, failed, still waiting, or an accepted risk) do not
ask. A commit that has not changed state since its last check therefore still costs one Brain call
per merge check once it is `CLEARED`.

The Forge LLM writes only the impact narrative shown to humans. Any claim it makes about a space
Brain did not resolve is dropped ([`narrative.ts`](apps/brain/src/narrative.ts)), and no gate state
reads it.

## 3. Commit binding: the 1-byte invalidation (Scenario E)

Every record is keyed by the full 40-character head SHA, and every MAC covers it. Git's commit hash
covers the tree, so changing one byte of one file yields a new head SHA, and nothing signed for the
old one applies to the new one.

Captured on 2026-12-02 in the live staging run on the Forge development environment (PR 3,
`src/auth/token.ts`, rule `D3.auth-token`, downstream spaces MPLAT and SECOPS):

```
signed head     592f0b7e3341b88e8f889350190bfabf153635e4
                  MCP petition to SECOPS posted on SECOPS-165 for this commit

$ printf '\n' >> src/auth/token.ts && git commit && git push          # one byte

tampered head   5558837f8816e03f93ba2202db7d1a9420714395

Gate   merge check on-code-pushed pr=3 -> FAILED (ANALYSIS_PENDING)
Gate   verdict for PR 3 @ 5558837f…: ANALYSIS_PENDING -> SIGNOFF_REQUIRED
Brain  AGENT_PETITION_VOIDED                    SECOPS-165 comment now reads "VOID: … Nothing here was approved"
MCP    ripple_get_blocking_policies             head 5558837f…, BLOCKED, MPLAT 0/1, SECOPS 0/1
MCP    ripple_petition_consent @ 592f0b7e       STALE_COMMIT: "That commit is not the head any more; …"
```

| Layer | What rejects the old commit |
|---|---|
| Gate merge check | Looks up the record for the *current* head only. No verdict yet → `ANALYSIS_PENDING` → FAIL; then `SIGNOFF_REQUIRED` at 0 of N. |
| Gate decision intake | A verdict or decision for a SHA that is no longer the head pointer is answered `STALE_SHA` and not stored; Brain reports the sign-off as `STALE_HEAD`. |
| MCP gateway | A petition pinned to an old commit returns `STALE_COMMIT`. Open petitions for the old head are voided on Jira and audited `AGENT_PETITION_VOIDED`. |

Old sign-offs count again only if exactly the signed commit becomes the head again (V4 below).

## 4. Invariants

Each row is a property the merge decision depends on. If it does not hold, the gate is wrong.

| Invariant | Enforcement | Code |
|---|---|---|
| **Zero LLM in the gate path.** | `MERGE_OUTCOME` over the stored record; the narrative is never read by a decision. | [`types.ts`](apps/gate/src/types.ts), [`merge-check.ts`](apps/gate/src/merge-check.ts), [`narrative.ts`](apps/brain/src/narrative.ts) |
| **40-char head SHA binding.** | Records, sign-offs and overrides are keyed by the full SHA and bound to the destination branch analysed; retargeting blocks until a new commit. | [`ids.ts`](packages/contracts/src/ids.ts), [`intake.ts`](apps/gate/src/intake.ts) |
| **Destination-branch `ripple.yml`.** | A PR cannot shrink its own blast radius; the PR head is read only when the destination has no declaration. | [`ripple-yml.ts`](apps/gate/src/ripple-yml.ts) |
| **No self-signing.** | Author and every commit author or co-author excluded, by account id, or by name where Git records only a name. | [`contributors.ts`](apps/gate/src/contributors.ts), [`decisions.ts`](apps/brain/src/decisions.ts) |
| **Commit-bound MACs, re-verified.** | Checked on receipt and at every merge check; an edited record fails `BLOCKED: ATTESTATION_INVALID`. | [`attest.ts`](packages/contracts/src/attest.ts), [`merge-check.ts`](apps/gate/src/merge-check.ts) |
| **Unverifiable owner fails closed.** | A `DEGRADED` roster cannot be signed by anyone, the project lead included. | [`eligibility.ts`](apps/brain/src/eligibility.ts), [`merge-check.ts`](apps/gate/src/merge-check.ts) |
| **Agents cannot consent.** | No MCP or Rovo tool signs, approves or overrides; nothing a tool writes is read by the merge check; the person an agent petitions for is barred from signing that commit. | [`tools.ts`](apps/brain/src/mcp/tools.ts), [`petition.ts`](apps/brain/src/mcp/petition.ts) |
| **Sealed append-only audit.** | Audit events are HMAC-sealed (`audit` label) and written once; an edit is detectable. | [`seals.ts`](apps/gate/src/seals.ts), [`audit.ts`](apps/brain/src/audit.ts) |

## 5. Threat model and hardening (RIPPLE-V1 … V8)

The adversarial battery ([`tests/verification`](tests/verification/README.md)) runs both real apps
against stand-ins for Bitbucket, Jira, the Teamwork Graph, the LLM and storage, with real `git` for
rebase and rogue-byte cases and the real Forge KVS adapter under a seeded scheduler (300
interleavings). Each open gap is a test named `[KNOWN GAP RIPPLE-Vn]` that fails the moment the gap
closes, so this table cannot drift from the code.

The offline stress suites in [`tests/adversarial`](tests/adversarial) (`npm run test:adversarial`)
fuzz the classifier (path, unicode and diff-syntax tricks, content cloaking, 10k-file diffs) and the
attestation (single-bit flips in every signed field, cross-tenant/repo/PR replay, canonical form).
Their open gaps are named `[KNOWN GAP ADV-…]` the same way.

**Closed**

| Id | Attack | Fix | Result |
|---|---|---|---|
| **V3** | A signer removed from the downstream team keeps signing, or keeps a signature counting, on the roster cached in the verdict | Brain re-resolves the **live** roster at sign time ([`ownership.ts`](apps/brain/src/ownership.ts) `liveMembership`), and again for every counted signer **at every merge check** ([`roster-check.ts`](apps/brain/src/roster-check.ts), [`merge-check.ts`](apps/gate/src/merge-check.ts) `decideLive`) | `SIGNER_REVOKED` at sign time; `BLOCKED: SIGNER_REVOKED` at merge time; `UNVERIFIABLE_DOWNSTREAM_OWNER` or `LIVE_ROSTER_UNAVAILABLE` if the live roster cannot be resolved or Brain cannot be asked |
| **V5** | A genuinely MACed sign-off from someone off the roster (faulty Brain, or a planted storage record) | Gate checks every sign-off against the roster in **its own attested verdict**, on receipt and at every merge check ([`state.ts`](apps/gate/src/state.ts) `signerUnauthorized`) | 403 / `BLOCKED: ATTESTATION_SIGNER_UNAUTHORIZED` |
| **V8** | A signature already given keeps counting after its signer leaves the team | The merge check asks Brain, with a fresh nonce, whether each counted signer is still on their space's live roster; the answer is sealed under `K` with the commit key and nonce, and anything but a verified `MEMBER` for every signer blocks ([`merge-check.ts`](apps/gate/src/merge-check.ts) `liveRosterFailure`) | `BLOCKED: SIGNER_REVOKED` from the first merge check after they leave; fails closed if Brain is unreachable |
| **V6** | A second spelling of the same decision (CRLF, upper-case hex, trailing data) verifying under a different MAC | Canonical form enforced before MAC computation and before verification, for decisions and verdicts | 400 `INVALID_ATTESTATION_CANONICAL_FORM`; old non-canonical records fail closed |

**Open, documented**

| Id | What does not hold | Needs | Kind |
|---|---|---|---|
| V1 | A breaking change in a file the declared one only re-exports reaches nobody. Declaring the directory avoids it | a file-level path in `ripple.yml` | design limit |
| V2 | A private change in a contract file blocks | nothing | design limit, safe side |
| V4 | Signatures count again if the branch is forced back to the signed commit | push access | by design: it is the commit that was signed |
| V7 | Racing events can leave the head pointer on an older commit until the next event or merge check. A merge is never permitted by it | bad timing | liveness |

**Accepted trust boundary.** Gate trusts the verdict Brain attested for a commit, rosters included,
and no single decision beyond what that verdict allows. Author exclusion and risk-officer identity
are enforced in Brain, not re-checked in Gate. Anyone holding `K` can attest a wider roster: `K` is
the root of trust between the two apps.

## 6. Consent and ownership

- **Only verified owners sign.** Brain resolves owners through the **Teamwork Graph**
  ([`team-graph.ts`](apps/brain/src/forge/team-graph.ts)) as the PR author
  (`api.asUser(...).requestTeamworkGraph`, scopes declared with `allowImpersonation: true`), in
  tiers: `SPACE_TEAM` (teams linked to the space) → `LEAD_TEAM` (the project lead's team) →
  `LEAD_ONLY` → `UNRESOLVED`. The roster is the lead plus the owning teams' members across every
  result page (up to 10 teams, 100 people). Because a missing graph scope returns empty data rather
  than an error, the roster is `VERIFIED` only if every read succeeded and every owning team
  returned members; otherwise `DEGRADED`, and nobody may sign.
- **Sign-offs bind to one commit**, and so do overrides.
- **Overrides need a risk officer.** The author or service lead can only *request* one, with a
  justification, which files a Jira ticket. The gate opens when an account on the risk officer list
  moves it to the configured status. An officer who requested it or worked on the change is refused.
- **Consent cards.** Each affected space gets one Jira task per pull request with an impact card and
  **Approve & Sign**, under the same rules as the Bitbucket panel.

## Agent interface (MCP / Rovo)

Three consent tools, served to MCP clients (Claude Code, Cursor, Devin) over a token-authenticated HTTP
endpoint and to Atlassian Rovo as Forge actions. A Jira admin issues each agent token (scoped to
named repositories, up to 90 days, stored only as a hash) and can revoke it.

| Tool | Reads or asks | Returns |
|---|---|---|
| `ripple_get_blocking_policies` | reads | Head commit, `PASSED` / `BLOCKED` / `NEEDS_RISK_OFFICER`, and per blocking space: team, files, signatures so far, who may still sign |
| `ripple_simulate_impact` | reads | What a diff would trigger against the main branch before anything is pushed. Same classifier as the gate; stores nothing |
| `ripple_petition_consent` | asks | Posts the agent's justification on the space's Jira consent card, tags who may sign, answers `PENDING_HUMAN_REVIEW`. Never more |

Reprobase adds three capsule tools on the same endpoint and agent: `reprobase_get_capsule`,
`reprobase_list_capsules` and `reprobase_rerun_capsule`. They read capsules and replay them on a
build; none can write a condition, a proof or a rerun result. See [docs/agents.md](docs/agents.md).

The MCP endpoint ran live on the Forge development environment in the 2026-12-02 staging run
(Scenarios C and E); it has not yet run against a production install. Full specification (agent
loop, canonical `git diff` command, error codes, limits of 20 petitions per PR and space and 30
calls a minute, client setup, Rovo agent): [`docs/agents.md`](docs/agents.md).

## Failure modes and boundaries

- **Required is required.** Blocking needs the check marked **Required** (Bitbucket Premium). On
  other plans it reports but does not block.
- PRs with more than 500 commits are blocked: their authors cannot all be checked.
- What is classified is the merge-base → head diff. With more than one merge base, or a merge commit
  that undoes a change a *rebase* strategy would replay, that is not all a merge brings in: allow
  squash or merge commits only.
- A decision is for a commit and its destination branch. Owners added to `ripple.yml` afterwards are
  not asked about a commit already decided; push to the PRs that should follow it.
- Overrides need a risk project, a status and at least one risk officer configured; until then
  nobody can override.
- Re-pairing rotates `K`, so commits decided earlier must be pushed again.
- A signed-off (`CLEARED`) commit asks Brain at every merge check whether its signers are still
  owners. While Jira or the Teamwork Graph cannot answer, that commit cannot merge.
- A commit whose signer has since left the team stays blocked; it does not reopen for a replacement
  sign-off. Push a new commit, which is analysed against today's roster.
- Forge storage makes editing an audit event detectable; it cannot prevent or prove a deletion.
- Teamwork Graph is in Preview; newly linked teams can take a few minutes to appear.
- Every downstream Jira project needs the configured consent issue type (default **Task**), or no
  consent card can be created there.

## Repository layout

```
apps/gate/          Bitbucket workspace app: merge check, PR panel (Svelte 5), web trigger
apps/brain/         Jira site app: web trigger, analysis queue, Forge LLM, MCP gateway
packages/contracts  Wire contract v1, schemas, branded ids, Result, HMAC signing and attestation
packages/capsule    Reprobase engine: redaction, diff, shrink, proof, exposure, capsules (no Forge, no I/O)
packages/demo-saas  Ledgerly, the simulated SaaS with 200 seeded customers and planted bugs
packages/store      Ledgerly Pay, the Break the store checkout, as a StoreRunner
packages/reprobase-cli  `reprobase run` and `reprobase pin` for Bitbucket Pipelines
tests/              Cross-app and MCP end-to-end tests; tests/verification: adversarial battery
tests/adversarial   Offline classifier fuzzing and attestation invariants
scripts/            Bundling, scope-boundary check, signed smoke request
docs/               Agent interface, capsule state format, Reprobase gate, platform checks
```

Logic depends on the interfaces in `apps/*/src/ports.ts`; only `apps/*/src/forge/` imports
`@forge/*`, and tests use the fakes in `apps/*/src/testing/fakes.ts`.

## Development

Node 24 (pinned in `.nvmrc`; run `nvm use`) for both the toolchain and the Forge CLI, which supports 22.x and 24.x only.

```bash
npm ci
npm run demo     # the local demo: Demo Lab on :5173, sign-off board on :5180 (Ctrl+C stops both)
npm run verify   # contracts build, typecheck, unit tests, verification battery, adversarial suites, no-any, scope boundary, bundle
```

Deploy (Forge uploads `dist/` as-is, so bundle first):

```bash
npm run bundle
cd apps/brain && npx forge deploy -e development --non-interactive
cd apps/gate && npx forge deploy -e development --non-interactive
```

Then install both apps and pair them as in [INSTALL.md](INSTALL.md#step-3-pair-gate-with-brain).
`RIPPLE_LLM_MODEL` (Brain, optional) picks the Forge LLM model; no other variable is used.

---

Built on Atlassian Forge for **Codegeist 2026** (Apps for Software Teams · Teamwork Graph).
Everything runs on Atlassian infrastructure, but the app-to-app web trigger call counts as egress,
so Ripple does not claim the *Runs on Atlassian* badge. [MIT](LICENSE).
