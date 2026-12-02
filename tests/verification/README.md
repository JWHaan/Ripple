# Verification battery

Adversarial tests of Ripple's invariants, in four tiers. Vitest, against both real apps; only Bitbucket,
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
| 7-day roster cache | feeds `estimated_signers` only. A signer must be on the roster attested with the commit **and** on the live roster resolved when they sign (else `SIGNER_REVOKED`, or `UNVERIFIABLE_DOWNSTREAM_OWNER` if it cannot be resolved) |

## Known gaps

Each is a test named `[KNOWN GAP RIPPLE-Vn]`. It passes while the gap exists and **fails once it is
fixed**; then make it an ordinary test and delete its row. Errors in its setup fail it, too.

| Id | What does not hold | Needs | Kind |
|---|---|---|---|
| V1 | A breaking change in a file the declared one only re-exports reaches nobody, and merges unasked. Declaring the directory avoids it | a file-level path in `ripple.yml` | design limit |
| V2 | A private change in a contract file blocks (safe side) | nothing | design limit |
| V4 | Signatures count again if the branch is forced back to the signed commit | push access | documented in the main README |
| V5 | Gate checks an attestation's MAC, not whether its signer is on the attested roster or an author | the pairing secret | defence in depth |
| V7 | Racing events can leave the head pointer on an older commit until the next event or merge check. A merge is never permitted by it | bad timing | liveness |
| V8 | A signature keeps counting after its signer leaves the team | nothing | policy decision |
