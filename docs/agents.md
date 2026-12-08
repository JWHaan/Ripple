# Ripple agent interface (MCP / Rovo)

This is the full specification of Ripple's agent interface. The summary is in the
[README](../README.md#agent-interface-mcp--rovo).

> **Status.** The MCP interface has not yet run on a live production Forge site. It is tested
> against stand-ins for Forge, Jira and Bitbucket, and the endpoint against the official MCP
> client. See [Know before you rely on it](#know-before-you-rely-on-it).

Coding agents open pull requests faster than the teams downstream can read them. Ripple gives them
an interface, and one rule: **agents decide what, code decides whether.** An agent can find out
what blocks its change, predict what a diff would affect, and argue its case to the people who own
the affected spaces. It cannot consent for them. There is no tool that signs, approves or
overrides, and nothing a tool writes is read by the merge check.

| Tool | Reads or asks | What it returns |
|---|---|---|
| `ripple_get_blocking_policies` | reads | The head commit, `PASSED` / `BLOCKED` / `NEEDS_RISK_OFFICER`, and per blocking space: team, files, signatures so far, and who may still sign |
| `ripple_simulate_impact` | reads | What a diff would trigger against the main branch, before anything is pushed. Same classifier as the real gate; stores nothing |
| `ripple_petition_consent` | asks | Posts the agent's justification on that space's Jira consent card, tags the people who may sign, and answers `PENDING_HUMAN_REVIEW`. Never anything more |

Reprobase adds three capsule tools on the same endpoint and in the same Rovo agent. A capsule is the
replayable record of a bug that one customer hits, kept on its Jira issue: the minimal conditions
that cause it, proof that each is needed, and how many other customers share them.

| Tool | Reads or reruns | What it returns |
|---|---|---|
| `reprobase_get_capsule` | reads | The capsule on an issue: conditions in plain words, the proof, exposure, reruns, the builds it can replay on, and a fix prompt |
| `reprobase_list_capsules` | reads | The newest capsules the caller may see (at most 20), optionally only `failing`, `fixed` or `regressed` ones |
| `reprobase_rerun_capsule` | reruns | Replays the failing scenario on one of the capsule's builds and records `passes`, `fails_same` or `fails_other`. The only evidence that a fix works |

No capsule tool takes a condition, a proof or an outcome as input: Reprobase computes every one.
They need no Bitbucket pairing, never use the Teamwork Graph or the Forge LLM, and a capsule whose
hash no longer matches says so (`intact: false`), offers no fix prompt and is not replayed.

The schemas are in [`packages/contracts/src/mcp.ts`](../packages/contracts/src/mcp.ts), the tools in
[`apps/brain/src/mcp`](../apps/brain/src/mcp), and the end-to-end tests in
[`tests/mcp.test.ts`](../tests/mcp.test.ts).

## The loop of an autonomous migration

```mermaid
sequenceDiagram
  autonumber
  participant A as Coding agent
  participant R as Ripple (tools)
  participant H as Downstream owners
  participant G as Merge check
  A->>R: ripple_simulate_impact(diff)
  R-->>A: impacted spaces, will_block_merge
  Note over A: split or narrow the change, then push
  A->>R: ripple_get_blocking_policies(pr)
  R-->>A: head_commit_sha, blockers, signers
  A->>R: ripple_petition_consent("acme/auth#7@sha", space, justification)
  R->>H: comment on the Jira consent card, reviewers tagged
  R-->>A: PENDING_HUMAN_REVIEW
  H->>G: Approve & Sign (attested, for this commit only)
  A->>R: ripple_get_blocking_policies(pr)
  R-->>A: PASSED
  Note over A,G: a new commit has no signatures, and ends every petition: start again
```

1. **Simulate before pushing.** Commit everything, and send all of what this prints, unedited:

   ```bash
   git diff --no-color --no-ext-diff --no-textconv --no-relative --full-index --find-renames -l1000 --diff-algorithm=default --ignore-submodules=none --src-prefix=a/ --dst-prefix=b/ origin/main...HEAD
   ```

   It names the base and pins every setting that could make git leave something out. A diff Ripple
   would only half understand, or that stops inside a file's header or a hunk, is refused, not called
   harmless. (One cut off exactly between two of them looks like a shorter one.) A file that git
   calls binary is judged by its name alone. If `main` has removed its `ripple.yml`, any finding
   counts as blocking, because the branch may still carry the file. If a refactor reaches three
   teams and only one part of it needs to, split it: the cheapest consent is the one you do not need.
2. **Push, then read the blockers.** Reading starts nothing: the push does. `BLOCKED` with an empty
   list means there is nobody to ask: the analysis is still running or has failed, or the pull
   request was retargeted or its record altered. If it stays, tell a human. `NEEDS_RISK_OFFICER`
   means the people left are too few, so stop and tell a human.
3. **Petition one space at a time**, with what that team has to do and when
   (`migration_strategy`), and a link to a test run (`automated_test_evidence_url`). Name the pull
   request and pin the commit: `acme/auth-service#7@<head_commit_sha>` is refused with
   `STALE_COMMIT` if somebody pushed since. A bare number works only for a token that lists exactly
   one repository.
4. **Wait for people.** Poll the blocking policies, minutes apart. Repeating a petition is harmless
   and posts nothing new.
5. **If a fix is needed, push it and start again.** Every signature and petition belonged to the
   commit before.

```json
{ "pr_id": "acme/auth-service#7@3f1c…", "downstream_space": "MOB",
  "justification": "Tokens gain a tenant claim. Old tokens stay valid for 30 days.",
  "migration_strategy": "Read `tenant` when present; make it required after 2027-01-31.",
  "automated_test_evidence_url": "https://bitbucket.org/acme/auth-service/pipelines/results/412" }
```

Expected failures come back as results an agent can act on, with a `code` and `retryable`:
`INVALID_INPUT`, `NOT_FOUND` (also when it may not see the repository), `AMBIGUOUS_PR`, `PR_NOT_OPEN`,
`STALE_COMMIT`, `NOT_BLOCKING`, `FORBIDDEN_SPACE` (it may not see who owns that space),
`NO_ELIGIBLE_SIGNER`, `PRINCIPAL_NEEDED` (the space cannot be signed without the person it acts for),
`ALREADY_PETITIONED`, `PRINCIPAL_ALREADY_SIGNED`, `RATE_LIMITED`, `NOT_PAIRED`,
`UPSTREAM_UNAVAILABLE`, `INTERNAL`.

## What keeps it honest

- **A petition is addressed by its commit**, like a signature, so any new commit ends it: a new head
  has none, on the card or in the tools, and going back to the old commit does not revive it once it
  is void. That the old *comment* says VOID is extra. It happens when the card moves to the new
  commit, or when somebody next opens the card; whatever could not be finished then, every later
  opening tries again. If the new commit no longer needs that space, nothing moves the card, so until
  it is opened only the comment's own words say that it ends with the commit.
- **Every attempt has a record and a comment of its own**, in the words and the name it was made in,
  and nothing ever rewrites them except to add VOID. So what the owners read is what the sealed hash
  covers, and there is never more than one standing comment for a commit and a space.
- **Whoever an agent acts for cannot be the consent.** Before a petition is posted, that person is
  barred from signing or overriding that commit: in every space, in every pull request that has the
  same commit, for good, whatever becomes of the petition. Having signed, or tried to, they cannot
  petition. The two cannot slip past each other; at worst both are refused. A petition that would
  leave a space of that pull request with too few signers is refused before anybody is barred. Spaces
  the agent may not see, and other pull requests with the same commit, are not looked at: what is
  refused would tell about them. There a new commit is the way out.
- **An agent learns no more than its person may.** A repository a token does not list is never
  looked up. Through Rovo, whose it is gets settled before anything else is done with it, and until
  then every answer is the same, outages included. The owners of a space are named only to someone
  who can browse it. A space that the main branch's `ripple.yml` does not declare is listed by its
  key alone, its owners are named to nobody, and it cannot be petitioned: whoever wrote the change
  may have chosen it.
- **Agent text is untrusted.** It is cleaned of control, invisible, blank and direction-changing
  characters and shown as plain text under *What the agent says (not verified by Ripple)*. It is
  never linked or parsed, and never sent to Gate. In the other direction, invisible characters in
  file, team and person names are spelled out before an agent reads them.
- **Every petition is on record** before anyone sees it: a sealed (tamper-evident) audit entry with
  the agent, its token, the person it acts for, the commit, and a hash of the exact words.
- **Limits:** one petition per commit and space, 20 per pull request and space, 30 calls a minute. A
  petition that failed or ended can be made again after two minutes, ten times at most. If a space
  has no card six minutes after the analysis, the petition opens it.

## Connecting an agent

**Claude Code, Cursor, Devin and other MCP clients.** A Jira admin opens **Apps → Ripple → Agent
access** and creates a token: a label, the repositories it may know about, and up to 90 days. It is
shown once and only its hash is stored. Calls are made on behalf of the admin who created it, so it
is that admin whom a petition bars. Reviewers see the label with the token's id, and a label cannot
contain *Ripple*, *Atlassian*, *Rovo* or *approved*.

```bash
claude mcp add --transport http ripple "$RIPPLE_MCP_URL" --header "Authorization: Bearer $RIPPLE_MCP_TOKEN"
```

Cursor (`.cursor/mcp.json`):

```json
{ "mcpServers": { "ripple": { "url": "${env:RIPPLE_MCP_URL}", "headers": { "Authorization": "Bearer ${env:RIPPLE_MCP_TOKEN}" } } } }
```

The endpoint is stateless JSON over HTTP and speaks MCP 2025-06-18, 2025-11-25 and 2026-07-28. The
token is a static bearer token, not MCP's OAuth flow.

**Atlassian Rovo.** The same tools are three Forge actions, used by the **Ripple consent guide**
agent and exposed through `rovo:mcp`. They act for the person chatting, who must be able to browse
the Jira space that owns the service. `petition-consent` is declared as a write, so Rovo is meant to
ask first; Ripple does not rely on that. Somebody whose Jira permissions cannot be read gets the same
answer for every repository, and a repository they may not see answers as a missing one does.

**Capsules.** Over MCP, a token may read and rerun any capsule on the site, as a Reprobase CLI token
may: a capsule holds redacted state only, and tokens are issued by a Jira admin. Through Rovo, a
capsule shows only if the person chatting can open its issue; an issue they cannot see answers as a
missing one. `rerun-capsule` is declared with the `TRIGGER` verb, so automation rules never call it.

## Know before you rely on it

- The agent interface has not run on a real Forge site yet. It is tested against stand-ins for Forge,
  Jira and Bitbucket, and the endpoint against the official MCP client.
- Capsule listing reads at most 100 capsule records, newest 20 shown. A site with more capsules
  lists only some of them.
- `rovo:mcp` is in Preview. From 5 January 2027 Forge requires an `app.rovo` block for it, which no
  published Forge CLI accepts yet, so deployments after that date need a manifest change.
- Jira may or may not notify people an app mentions. Ripple tags reviewers and never claims that
  they were notified.
- `estimated_signers` is an estimate: rosters are resolved when the real commit is analysed.
- A signature is an attestation by Ripple that an eligible person approved in Jira or Bitbucket, not
  a personal cryptographic key.
- Inside a web trigger, Forge does not document whether the Teamwork Graph can be read for a named
  user. If it cannot, the estimate uses the last verified roster of the space.

