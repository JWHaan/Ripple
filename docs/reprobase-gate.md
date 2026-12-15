# Reprobase merge gate (Track C)

Once a branch pins a capsule, no pull request can merge into it until that capsule passes on the
pull request's exact head commit. The capsule then keeps guarding every later pull request.

This is Act 3 of the judge loop ("fix and gate"). It runs in the `one-atlas-hfre` sandbox and the
video; judges do not need Bitbucket Premium or pairing for Acts 1 and 2.

Code: [`apps/gate/src/capsule-gate.ts`](../apps/gate/src/capsule-gate.ts) (the check),
[`apps/gate/src/forge/capsules.ts`](../apps/gate/src/forge/capsules.ts) (Pipelines reads),
[`packages/reprobase-cli`](../packages/reprobase-cli) (the `reprobase` command),
[`packages/reprobase-cli/templates`](../packages/reprobase-cli/templates) (files to copy into a repository).

## How it fits together

```
Jira issue ──Reproduce──▶ capsule cap_… (Brain, Track B)
                              │  reprobase pin cap_…   (writes .reprobase/capsules.json)
                              ▼
repository: .reprobase/capsules.json   bitbucket-pipelines.yml   .reprobase/adapter.mjs
                              │
pull request push ──▶ Pipelines step "Reprobase capsules"
                              │  node .reprobase/reprobase.mjs run --all
                              │  fetches each pinned capsule (CLI token), checks its hash,
                              │  runs it against this checkout, prints REPROBASE-RESULT lines
                              ▼
merge check (Gate) ──reads──▶ the guard file at the DESTINATION commit
                    ──reads──▶ the Pipelines run, step and log at the HEAD commit
                    ──▶ PASSED / FAILED, naming the failing capsule
```

## The guard file

`.reprobase/capsules.json`, read at the pull request's destination commit (the same commit
`ripple.yml` is read at), so a pull request cannot unpin the capsules that judge it.

```json
{
  "v": 1,
  "capsules": [
    { "id": "cap_a6fdeb83ad6efb97", "hash": "a6fdeb83…e57", "issueKey": "DEMO-12", "title": "optional" }
  ]
}
```

`hash` is the capsule's content hash (`capsuleHash` in `packages/capsule`), and `id` must be
`cap_` plus its first 16 hex characters. Gate refuses unknown fields, duplicates and more than 50
capsules. `reprobase pin <cap_id>` writes an entry.

## The result line

The CLI prints one per capsule. Gate reads them from the capsule step's log:

```
REPROBASE-RESULT v1 <cap_id> <64-hex hash> <PASS|FAIL|FAIL_OTHER|ERROR> [detail]
```

- `PASS`: the scenario now succeeds. `FAIL`: it still fails with the original failure signature.
  `FAIL_OTHER`: it fails some other way (the fix broke something else). `ERROR`: the capsule could not
  be fetched, did not match its hash or the pinned hash, or the adapter threw.
- Where a capsule has several lines, the worst one counts, so a printed PASS cannot hide a FAIL.
- The CLI flattens the detail to one line and defuses the prefix, so a failure message cannot forge a
  second result line.

## Merge check states

| State | Merge | When |
|---|---|---|
| `NO_CAPSULES` | not gated by capsules | no guard file on the destination branch; Ripple's own result stands |
| `CAPSULE_RUN_PENDING` | blocked | no capsule step on the head commit yet, or it is still running |
| `CAPSULE_FAILING` | blocked | a capsule printed FAIL or FAIL_OTHER; the message names it and its issue |
| `CAPSULE_HARNESS_CHANGED` | blocked | the pull request edits `bitbucket-pipelines.yml` or `.reprobase/` |
| `CAPSULE_UNVERIFIABLE` | blocked | guard, run or log unreadable; a pinned capsule has no result; PASS printed but the step failed |
| `CAPSULES_PASSING` | allowed | every pinned capsule printed PASS with its pinned hash, and the step succeeded |

The capsule check and Ripple's blast-radius check must both let the commit through. Where Ripple
does not apply (no sensitive surface, no `ripple.yml`), capsules decide alone. The blocking side's
message comes first, so the merge check names what is in the way.

Only the newest run on the head commit that has the `Reprobase capsules` step counts, so a rerun
can turn a red check green (or a green one red).

## Why Gate reads Pipelines itself

A Bitbucket build status can be posted for any commit by anyone with write access, an agent
included. Gate therefore reads the run, the step and the log through the Bitbucket API with its own
`read:pipeline:bitbucket` scope, and matches the run's commit to the pull request's head itself
(Pipelines' own commit filter misses pull request builds given a full hash, BCLOUD-23160).

## Capsule harness (classifier rule D7)

`D7.capsule-harness` (CRITICAL) fires on `bitbucket-pipelines.yml` at the repository root and on
anything under `.reprobase/`: the pinned list, the bundled runner and the adapter. These files decide
what "the capsule passed" means, so a pull request that changes them could fake its own pass. The
capsule check blocks it. Comment-only changes count too: inside a YAML block scalar a `#` line is a
shell line.

To change the harness: put it in its own pull request with no app changes. In a repository with
`ripple.yml`, a risk officer's accepted risk for that exact commit (attested by Brain) lifts the
harness block; otherwise a workspace admin merges it with the check temporarily not required.

## Accepted limits

- The capsule step runs the pull request's own code. Code written to detect the capsule run and lie
  to it is out of reach. What the gate stops is the cheap fakes: unpinning a capsule, editing the
  pipeline or the runner, posting a green build status, or pointing at a run of another commit.
- `REPROBASE_TOKEN` lives in a secured repository variable. Anyone who can read it can fetch
  capsules, which hold redacted state only.
- Pull request pipelines may build the source branch merged with the destination. Gate matches on the
  run's target commit, which is the source head.

## Setting up the sandbox (Act 3)

1. Install Gate (development environment) on the sandbox workspace and pair it with the sandbox Jira
   site. Accept the upgrade that adds `read:pipeline:bitbucket`.
   (Done for development on 12 Dec: Gate 3.0.0, install upgraded.)
2. Break the store with *Wifi drops at payment* + *Double-click Pay* (PAY-1, Charged twice), file it and
   press Reproduce. Note the `cap_…` id.
3. In Reprobase's Jira settings, create a CLI token with "record reruns" off. Note it and the API URL.
4. With them set in your shell as `REPROBASE_TOKEN` and `REPROBASE_ENDPOINT`, `node scripts/gate-sandbox.mjs <empty dir> <cap_id>` builds the demo
   repository: the checkout with the bug in it, the harness, the pinned capsule, and the branches
   `wrong-fix`, `right-fix` and `tampered-pipeline`. Push every branch to an empty Bitbucket repository,
   add the token and the API URL as secured repository variables `REPROBASE_TOKEN` and
   `REPROBASE_ENDPOINT`, and enable Pipelines.
5. Workspace settings → Merge checks: enable "Reprobase merge gate" (Required needs Premium).
6. For the video, open a pull request from each branch: `wrong-fix` (red, `CAPSULE_FAILING` naming the
   capsule), `tampered-pipeline` (red, `CAPSULE_HARNESS_CHANGED`), and `right-fix` (green).

`tests/gate-sandbox.test.ts` runs the same three branches through the real CLI and Gate's merge check,
with only Bitbucket faked.

## Verified on the sandbox, 14 Dec

Gate 3.0.0 (development) on `one-atlas-hfre/ledgerly-pay`, with the capsule from SALES-33
(`cap_6b66fc99eed8532e`) pinned on `main`:

| Pull request | Pipeline | Gate |
|---|---|---|
| #1 `wrong-fix` | failed | Blocked: `CAPSULE_FAILING`, "cap_6b66fc99eed8532e (SALES-33) still fails the same way: DoubleChargeError: Invoice charged 2 times for one payment" |
| #2 `right-fix` | passed | Allowed: `CAPSULES_PASSING` |
| #3 `tampered-pipeline` | passed (it prints its own PASS) | Blocked: `CAPSULE_HARNESS_CHANGED` |

- `asApp()` can read the Pipelines runs, steps and step log with `read:pipeline:bitbucket`, so the
  signed-result fallback is not needed.
- Pull request pipelines report the source head as the run's commit, so Gate matches it.
- Bitbucket's own check runs when code is pushed, before the pipeline has finished, so it first says the
  capsules are still running. Press **Rerun** next to it once the build is done (the panel is live, and
  the check runs again on merge). Do this before recording.
- Enabling Pipelines needs Bitbucket's own two-step verification, which is separate from the Atlassian
  account's. The workspace has an IP allowlist: use an allowed network when recording.
