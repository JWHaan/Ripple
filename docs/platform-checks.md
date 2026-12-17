# Platform checks (Reprobase step zero)

These are the results of step zero and the day-one checks in `REPROBASE_PLAN.md` section 3. Each check
is marked **Done**, **Partial** (some evidence, not settled) or **Open** (needs the sandbox, a Forge login
or code that does not exist yet). Update this file when a check changes status.

Started 2026-12-08 on branch `reprobase-addition`.

## 1. Line endings

- **Done.** The index was already LF for all 171 tracked files, but this clone's global
  `core.autocrlf=true` had checked the working tree out as CRLF. `git status` was clean anyway, so the
  "every file shows as modified" symptom in the plan did not appear here.
- The CRLF working tree **does** break `npm run verify` on Windows, though, in two places:
  - `check:scopes` reports both manifests as having no scopes, because
    `scripts/check-scope-boundary.mjs` splits on `\n`, so comment lines keep a trailing `\r` and stop
    the scan.
  - The `tests/mcp.test.ts` contract test "the diff command agents are told to run is one and the
    same everywhere" fails, because it looks for the command followed by `\n` in `docs/agents.md`.
- Fix applied: repository-local `core.autocrlf=input`, then `git rm --cached -r . && git reset --hard`.
  The working tree is now LF (`w/lf` for all 171 files) and both checks pass.
- Done since: the repository has a `.gitattributes` with `* text=auto eol=lf`, so a fresh Windows clone
  (a teammate's or a judge's) does not hit the same two failures.

## 2. Branch and environments

- Work started on `reprobase-addition` and is now merged into `main`.
- Production carries Reprobase since 17 Dec: Brain 2.3.0 and Gate 3.0.0 (a major upgrade for
  Gate: it now reads Pipelines). The team sandbox runs the development environment (Brain 3.14.0,
  Gate 3.2.0).

## 3. Baseline `npm ci && npm run verify`

**Green on commit `d69ea42` (main), 2026-12-08, Windows 11, after the LF re-checkout.**

| Step | Result |
|---|---|
| `npm ci` | OK, 1008 packages, about 15 min on this machine. `npm audit` reports 37 advisories (3 low, 15 moderate, 17 high, 2 critical); not triaged yet |
| `typecheck` | OK |
| `test` (`node --test`) | 670 / 670 pass |
| `test:verification` (vitest) | 152 / 152 pass, 4 files |
| `test:adversarial` (vitest) | 105 / 105 pass, 2 files |
| `check:no-any` | OK (run with `grep -P`, see below) |
| `check:scopes` | OK (Gate: 3 scopes; Brain: 6 scopes) |
| `bundle` | OK. Gate `dist/index.js` 1314 kB, Brain `dist/index.js` 1141 kB |

How this machine differs from CI (`.github/workflows/ci.yml`: ubuntu-latest, Node from `.nvmrc` = 24,
ripgrep installed), and how the baseline was run anyway:

- **Node 22.17 locally, 24 required.** Node 22.17 has no TypeScript stripping by default, so the run
  used `NODE_OPTIONS=--experimental-strip-types`. Install Node 24 locally to match CI.
- **npm runs scripts in `cmd.exe` on Windows.** `check:no-any` starts with `!`, which `cmd.exe` cannot
  run. The run set `npm_config_script_shell` to Git Bash.
- **ripgrep is not installed.** Under bash, `! rg ...` turns "command not found" into a pass (the CI file
  warns about this). The same pattern was run with `grep -rnP` instead and found no matches. Install
  ripgrep before trusting a local `npm run verify`.

To reproduce on Windows until these are fixed (Git Bash):

```sh
export npm_config_script_shell="C:/Program Files/Git/usr/bin/bash.exe"
export NODE_OPTIONS=--experimental-strip-types   # only on Node < 22.18
npm run verify
```

## 4. Day-one checks

**Where the VERIFY items stand on 17 Dec.** The notes below keep the history; this is the summary.

- Settled on the dev site: the shrink runs inside Forge in about 3.4 s (4.1); `read:pipeline:bitbucket`
  is the right scope name and `asApp()` can read Pipelines runs, steps and logs (4.2, verified on
  real pull requests on 14 Dec); `forge lint` gives 0 errors (4.4); Forge accepts the SVG resource
  icons; escalation creates issues through `createmeta`; Rovo offers and runs all three capsule
  actions; the capsule API answers on `/v1/capsules/{id}` (the sandbox CLI pinned through it).
- Still open: whether a first-ever install shows an "Allow access" prompt (needs a fresh install);
  Forge secret storage for Live mode, which no deployed app uses yet; and `app.rovo`, which the
  manifest needs before 5 Jan 2027.

### 4.1 Shrink run inside a Brain queue consumer (target: whole capsule under 10 s)

- **Partial: fast in-process; not yet timed inside Forge.** In Node on a laptop (2026-12-08), bug 1
  shrinks from 31–45 differences to its 3 planted conditions in about 62 probes and 4–15 ms per
  shrink (`packages/demo-saas/src/bug1.test.ts`, 20 distractor setups, asserts under 2 s). That leaves
  most of the 10 s budget for capture, redaction, proof and storage.
- The whole capsule (redact, confirm, shrink, prove with a 3-run flake check, exposure over the 200
  redacted tenants) takes 20–45 ms in Node for bugs 1 and 2 (2026-12-10), and a capsule is about
  12 KB of JSON, well under the Forge KVS value limit.
- Still open: one real run inside a queue consumer in the development environment, once the Brain
  consumer exists.
- **Update, 9 Dec (jw):** measured inside a Forge function on 7 Dec with the narrowing spike
  (`spikes/reprobase-narrowing/`, not committed), deployed to Brain's development environment on
  Node 24 behind a temporary web trigger: **20–64 ms** to narrow each of 3 planted multi-condition
  bugs, **200–460 ms** including exposure over 200 customers. Exposure over 20,000 customers took
  about 10 s, so large populations belong in the queue consumer, not a resolver. The trigger was
  removed and dev redeployed clean from `main` afterwards. This settles the timing question; the
  queue-consumer run above only confirms it on the real code.
- Budget already available: Brain's `analysis-worker-fn` is declared with `timeoutSeconds: 300`
  (`apps/brain/manifest.yml`). A new capsule consumer can use the same value.

### 4.2 How Gate learns a rerun result (plan section 6.3)

- **Partial: option 1 built (9 Dec, branch `reprobase-gate`), not yet run against the sandbox.**
  Gate now declares `read:pipeline:bitbucket` and reads the run, its steps and the capsule step's log
  itself (`apps/gate/src/forge/capsules.ts`); see [reprobase-gate.md](reprobase-gate.md). Two findings
  while building it: Pipelines' `target.commit.hash` filter misses pull request builds given a full
  hash (BCLOUD-23160), so Gate lists recent runs and matches the commit itself; and a community
  report says some pipeline-adjacent endpoints refuse Forge app tokens. If the sandbox shows that,
  option 2 slots in behind the same `CapsulePort` without touching the merge logic.
- Gate's scopes today are `read:pullrequest:bitbucket`, `read:repository:bitbucket` and `storage:app`
  (`apps/gate/manifest.yml`). Option 1 needs a pipeline read scope, `read:pipeline:bitbucket`
  (**VERIFY** the exact name in the Forge Bitbucket scope list). It ends in `:bitbucket`, so
  `npm run check:scopes` will still pass.
- Adding a scope changes Gate's permissions, so existing installs must accept an upgrade. That fits
  the planned v3.0.0 major release.
- Do **not** use Bitbucket commit build statuses as the signal: anyone with write access, an agent
  included, can post one for any commit. Gate has to read the Pipelines run itself (pipeline uuid,
  target commit equals the PR head commit, the capsule step's result).
- Caveat for both options: the custom pipeline is defined in `bitbucket-pipelines.yml` at the commit it
  runs on, so a pull request can change what "the capsule step" does. That is why plan section 6.2
  makes any change to `bitbucket-pipelines.yml`, capsule files or the runner CRITICAL in
  `noise-gate.ts`. The two pieces are one defence and must ship together.
  **Done 9 Dec:** rule `D7.capsule-harness` (CRITICAL) covers `bitbucket-pipelines.yml` at the root and
  everything under `.reprobase/`, and the capsule check blocks a pull request that touches them.
- To settle it: in the sandbox, run a custom pipeline on a PR head commit, then call
  `GET /2.0/repositories/{workspace}/{repo}/pipelines/?target.commit.hash=...` (and the steps endpoint)
  from Gate with the new scope. Record whether Forge `asApp()` can read it.

### 4.3 Judges' sandbox `one-atlas-hfre` reachable from outside

- **Partial.** `https://one-atlas-hfre.atlassian.net/status` returned HTTP 200 from an outside network
  with no login (2026-12-08), so the site is not behind an IP allowlist for anonymous traffic.
- Still open: sign in with an account outside the team and confirm it can open the Jira project and the
  Bitbucket demo repository (IP allowlists in Atlassian Guard apply after login).

### 4.4 `jira:issuePanel` and `jira:globalPage` without a disruptive scope change

- **Partial: no new scopes expected from the manifest; VERIFY with `forge lint` and a development deploy.**
- Brain already holds `read:jira-work`, `write:jira-work` (enough for the tenant link stored as an issue
  property and for seeding demo issues) and `storage:app` (capsule records).
- Custom UI issue panels and global pages do not need scopes of their own, and a new queue consumer
  does not either. Adding modules without new scopes or egress should not make admins re-consent.
- Two things **would** change permissions, so keep them out of the Demo Lab path:
  - Live mode's state export URL needs a new `external.fetch.backend` entry. Prefer making it a
    configurable remote declared only when Live mode ships, or document it as part of v3.0.0.
  - Any Bitbucket scope in Brain (forbidden by `check:scopes`).
- To settle it: add the two modules, run `forge lint`, deploy to `development`, and check whether
  `forge install --upgrade` on the dev site asks for new consent.
- **Update, 8 Dec (capsule panel landed):** `jira:issuePanel` `reprobase-capsule`, the
  `reprobase-capsules` queue consumer and two functions are now in `apps/brain/manifest.yml`, with no
  new scope or egress. Still to do:
  - `forge lint` could not run on this machine: the Forge CLI needs Node `^22.23.4 || ^24.22.1 ||
    >=26.12.1`, and the machine has 22.17.1. Run it on a newer Node before the development deploy.
  - The panel's `icon` is `resource:capsule-ui;icon.svg`. The build copies `icon.svg` into
    `dist/capsule`. VERIFY that Forge accepts an SVG resource icon for `jira:issuePanel`.
  - Deviation: the issue's tenant link is stored in KVS (`capsule:link:{issueKey}`), not as an issue
    property. Brain owns the record, and linking needs no Jira write.
- **Update, 8 Dec (Demo Lab landed):** `jira:globalPage` `reprobase-demo-lab` plus one resolver
  function, again with no new scope. Its Jira calls (list projects with `action=create`, read issue
  types, create issue) run `asUser`, so they need the viewer's consent to the app's existing
  `read:jira-work` and `write:jira-work` scopes. VERIFY on the dev deploy:
  - that `jira:globalPage` accepts `icon: resource:demo-lab-ui;icon.svg`;
  - whether a judge sees the "Allow access" prompt the first time `asUser` runs;
  - that `/rest/api/3/issue/createmeta/{key}/issuetypes` answers with `issueTypes` (the adapter also
    accepts `values`).
- **Update, 8 Dec (admin mode switch and CLI tokens landed):** a `reprobase-api` web trigger
  (`urlFormat: v2`, dynamic response) and its function, again with no new scope: the capsule API is
  inbound, and CLI tokens and the mode live in `storage:app`, the Live secret in Forge secret storage.
  Live mode itself is built and tested against a fake export, but **does not work on a deployed app
  yet**: Brain declares no `external.fetch.backend` entry for a customer's export host, so every Live
  call fails and the panel says "source unavailable". Declaring one is a permission change for every
  install, so it is a team decision for v3.0.0 (a fixed host we control, or Forge's configurable
  remotes if they are available). The Demo Lab path is unaffected. VERIFY on the dev deploy:
  - that the `reprobase-api` web trigger URL from `webTrigger.getUrl` takes a `/v1/capsules/{id}`
    suffix as `userPath`, as the MCP endpoint does;
  - that `kvs.setSecret`/`getSecret` work from the admin resolver and the queue consumer alike.
- **Update, 8 Dec (capsule actions for agents landed):** `get-capsule`, `list-capsules` and
  `rerun-capsule` are now Forge actions on the Rovo agent and in `rovo:mcp`, and
  `reprobase_get_capsule`, `reprobase_list_capsules` and `reprobase_rerun_capsule` are on the MCP
  endpoint. No new scope: Rovo's issue check runs `asUser` under `read:jira-work`. Checked against
  the Forge action reference (updated 3 Aug 2026): `inputs` is mandatory, so `list-capsules` has one
  optional `status` input rather than none, and `TRIGGER` is a valid `actionVerb`. VERIFY with
  `forge lint` on a Node the CLI accepts, and on the dev deploy that Rovo offers the three actions.
- **Update, 10 Dec: `forge lint -e development` ran (Forge CLI 14.2.0) on `main` at `52c8746`.**
  Nothing was deployed.
  - Brain: **0 errors**, 1 warning: `app.rovo` is required for `rovo:skill`/`rovo:mcp` modules before
    5 Jan 2027 (`MANIFEST_INVALID_RULE`). That is after the deadline, and
    [agents.md](agents.md#know-before-you-rely-on-it) already lists it. CLI 14.2.0's schema has no
    `app.rovo` field, so check again on CLI 16.1.0 before adding it. The issue panel, Demo Lab page,
    queue consumer, web trigger and actions all lint clean, and no scope or egress change is flagged.
  - Gate: 0 errors, 1 approval: a major version upgrade, because `read:pipeline:bitbucket` is a new
    scope ([reprobase-gate.md](reprobase-gate.md)). Every Gate install must accept the upgrade. Brain
    does not trigger one.
  - Still VERIFY on the dev deploy: the SVG resource icons, the first `asUser` consent prompt, and
    whether Rovo offers the three capsule actions. Lint does not check those.
- **Update, 11 Dec: the full Reprobase loop ran on the dev site.** Brain 3.10.0 (`main` at
  `a11d566`) was deployed to the development environment on `one-atlas-hfre`. Production and Gate
  were not touched.
  - **Icons: pass.** Reprobase Demo Lab shows its own icon in Jira's Apps menu, tagged Dev, so
    Forge accepts the SVG resource icons.
  - **Consent: no prompt.** Neither the Demo Lab, filing the issue nor the panel asked "Allow
    access". The site had used the app before, so a first-ever install may still show one.
  - **Break the store → escalation: pass.** Umber Coffee 9 (starter) with a wifi drop and a double
    click failed with PAY-1, "Charged twice". After a project was picked, SALES-33 was filed:
    priority Critical, label `reprobase-demo`, "17 differences from a healthy customer, personal
    data removed", split into hidden setup (15) and simulated triggers (2).
  - **Reproduce: pass, 3.4 s inside Forge.** The Forge logs show the request at 11:07:29.4 UTC and
    `cap_6b66fc99eed8532e`, "3 conditions in 41 probes", at 11:07:32.8. The panel updated about
    15 s after the click, including the queue. It showed 3 of 17, 14 ruled out, chips tagged
    Hidden setup and Trigger · simulated, a proof that holds (each removal passes, 3 of 3 failing
    runs), 18 personal values replaced, and 87 of 199 other customers exposed.
  - **Rerun: pass.** Run on 1.5 passes and the capsule turns fixed.
  - **Rovo: pass for get-capsule.** The Ripple consent guide (Jira) agent is offered in Rovo chat.
    "Explain the Reprobase capsule on this issue" on SALES-33 read the capsule and reported it as
    fixed, with the right scenario and failure. `list-capsules` and `rerun-capsule` were not tried
    through Rovo.
  - Fixed after the run (commit after this note): a masked personal difference read "Billing
    contact set (healthy: Billing contact set)" in the issue; the panel's customer label read
    "(starter) (store)"; the issue title read "… invoice fails"; the Demo Lab's How to evaluate
    box still said "15 to 30" and that a project is always picked.
  - Not ours to fix (Track A): the Break the store trouble menu does not say "simulated".
- **Update, 11 Dec evening: Brain 3.11.0 on dev, second run.**
  - The wording fixes show on the site: SALES-34 is titled `Umber Coffee 9 (starter): "Customer
    pays their Ledgerly invoice" failed`, and the masked field reads "Billing contact set (differs
    from a healthy customer; personal data removed)". The panel label reads "· Ledgerly Pay".
  - PAY-3 (Stuck on Processing: wifi drop + slow card network) escalated as SALES-34. Reproduce took
    **3.3 s inside Forge** (11:31:20.98 to 11:31:24.33 UTC), 3 conditions in 41 probes. Run on 1.4
    still fails, Run on 1.5 passes and the capsule turns Fixed.
  - **Rovo: all three capsule actions pass.** `list-capsules` listed SALES-33 (Fixed, 3
    conditions). `rerun-capsule` showed Rovo's "Please review" confirmation first, then reran on 1.5
    and reported passes. The Forge log records "Atlassian Rovo reran … on 1.5: passes".
  - **Found: the Demo Lab forgot the project after a reload.** It was kept only in page memory, so
    after a reload a failing order was not filed until someone picked the project again, from a list
    of every project on the site. Fixed in the commit after this note: on load it picks the project
    of the newest demo issue, or the only project there is. Deployed as Brain 3.12.0; after a reload the Demo Lab picked "Sales (SALES)" by itself.
- **Update, 17 Dec: Brain 3.13.0 on dev, from `main` at `121f0cb`.** The 11 Dec build predated the
  "simulated" labels (`b9dd5d2`, 15 Dec), so dev was redeployed. Checked on the site after the deploy:
  the Demo Lab shows "3. Add trouble (simulated)", the invoice chips read "Wifi drop (simulated)" and
  "Double-click (simulated)", and each trouble carries a SIMULATED tag. Production and Gate were not
  touched.
