# Verification battery

Adversarial tests of Ripple's invariants, in five tiers. Tier 5 covers Reprobase capsules (minimisation, proof, tamper evidence, redaction) against the real capsule package and Ledgerly. Vitest, against both real apps; only Bitbucket,
Jira, the Teamwork Graph, the model and storage are stand-ins. Rebase and rogue-byte tests use real
`git`. The race tests run the real Forge KVS adapter under a seeded scheduler (300 interleavings).

```bash
npm run test:verification                  # also part of `npm run verify`
RIPPLE_LOGS=1 npm run test:verification    # with the apps' own log lines
```

Files end in `.spec.ts` so that `npm test` (node:test) does not pick them up.

## Where the brief and Ripple use different words

| Brief | Ripple |
|---|---|
| `MERGE_PERMITTED` / `MERGE_BLOCKED` | `success` of the merge check response: `PASSED` and `INELIGIBLE` permit, `FAILED` blocks |
| `ERR_SHA_MISMATCH` | `STALE_SHA` (old attestation as it was), HTTP 401 (relabelled), `ATTESTATION_INVALID` (planted in storage) |
| `AUTHOR_EXCLUSION_VIOLATION` thrown | `AUTHOR_CANNOT_SIGN` / `PETITIONER_CANNOT_SIGN` returned |
| HMAC(secret, SHA, policyId, approverId) | HMAC over workspace, repository, pull request, SHA, space, account, authorization, time, type |
| `policyId: 'POL_BILLING'` | `downstream_space: 'BILLING'`, a Jira space key |
| `prId: 'PR_1'`, `rationale` | `pr_id: '7'`, `justification`. The brief's own spelling is tested to be `INVALID_INPUT` |
| dependents by import | dependents by declared path in `ripple.yml` |
| 7-day roster cache | feeds `estimated_signers` only. A signer must be on the roster attested with the commit **and** on the live roster resolved when they sign (else `SIGNER_REVOKED`, or `UNVERIFIABLE_DOWNSTREAM_OWNER` if it cannot be resolved), **and still on it at every merge check** (else `BLOCKED: SIGNER_REVOKED`; `BLOCKED: LIVE_ROSTER_UNAVAILABLE` if Brain cannot be asked) |

## Known gaps

Each is a test named `[KNOWN GAP RIPPLE-Vn]`. It passes while the gap exists and **fails once it is
fixed**; then make it an ordinary test and delete its row. Errors in its setup fail it, too.

| Id | What does not hold | Needs | Kind |
|---|---|---|---|
| V1 | A breaking change in a file the declared one only re-exports reaches nobody, and merges unasked. Declaring the directory avoids it | a file-level path in `ripple.yml` | design limit |
| V2 | A private change in a contract file blocks (safe side) | nothing | design limit |
| V4 | Signatures count again if the branch is forced back to the signed commit | push access | documented in the main README |
| V7 | Racing events can leave the head pointer on an older commit until the next event or merge check. A merge is never permitted by it | bad timing | liveness |

## Accepted limits / trust boundary

What Gate checks on its own, and what it takes from Brain on trust. These limits were accepted
when V5 was closed (Gate now checks every sign-off against the roster in the verdict Brain
attested). They have no test, because there is nothing for Gate to check them against.

| Limit | Why Gate cannot check it | What enforces it instead |
|---|---|---|
| **Author exclusion at Gate.** Gate does not check that a signer is not the pull request's author or a co-author | Gate's stored record does not keep the author or co-authors. Checking at merge time would mean fetching contributors from Bitbucket on every merge check | Brain refuses `AUTHOR_CANNOT_SIGN` before signing (account id and name, against the live roster name too), and an attested sign-off cannot be altered |
| **Risk officer verification at Gate.** Gate does not check that whoever accepted a risk is a risk officer | The risk officer list exists only in Brain's admin settings, and Gate never sees it | Brain checks the officer against its live settings, and refuses author, co-author, requester and petitioner, before it attests a `RISK_ACCEPTED` decision |

The boundary: Gate trusts the **verdict** Brain attested for a commit, including its rosters. It
does not trust any single **decision** beyond what that verdict allows. Anyone holding the pairing
secret can still attest a verdict with a wider roster. That secret is the root of trust between
the two apps.
