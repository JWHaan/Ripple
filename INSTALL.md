# Ripple: Judge & Evaluator Quickstart (2-Minute Setup)

Ripple is two Atlassian Forge apps that work as a pair:

| App | Installs on | Does |
|---|---|---|
| **Ripple Brain** | a Jira Cloud site | Resolves downstream owners through the Teamwork Graph, explains impact, records sign-offs as attestations |
| **Ripple Gate** | a Bitbucket Cloud workspace | Classifies each pull request, shows the Ripple panel, and runs the **Ripple blast-radius gate** merge check |

The two apps have to be paired with each other before either one does anything (Step 3).

> **No setup at all?** Use the pre-configured sandbox described under
> [Sandbox access](README.md#sandbox-access) in the README.

> **Judging Reprobase?** You only need Jira. Skip Bitbucket and pairing and follow
> [Reprobase: Jira only](#reprobase-jira-only-about-3-minutes) at the bottom of this page.

## Prerequisites

- An Atlassian Cloud site with **Jira**, where you are a **Jira administrator**.
- A **Bitbucket Cloud** workspace, where you are a **workspace administrator**.
- Your Bitbucket account and your Jira account are **the same Atlassian account**. Ripple looks up
  a pull request author's teams in the Teamwork Graph as that author.
- At least two Jira projects (spaces):
  - one for the service you change, for example `PLAT`;
  - one or more downstream, for example `SECOPS`, each with a **project lead** or a **team linked
    to it**. Ripple asks those people to sign.
- A second person on a downstream team. The author of a pull request can never sign it.

## Step 1: Install Ripple Brain on Jira

1. Open the Ripple Brain install link:
   **[Install Ripple Brain on Jira](https://developer.atlassian.com/console/install/439e8084-83f3-4a9c-ac2f-fd37ade55231?signature=AYABeFhS2%2Fy24SMLkwPoaIUpb0oAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBa93wtjQe6H6uiOjcm3e1GwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDFEiwjqnVtsWc15pNgIBEIA7Pii3gqtsikamIQvcjdyXZ74rMUEZjPG1ZD6TcV0Qo5MGEMq8bXmoT5bkl%2Fd0n61n6QfVySDMvlcZq%2FcAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGo7XOXSGS2eiEzlZM88nH0AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMTJOi29D0nrFUQOOHAgEQgDvfbZLiULzDG1qVvb4Ef5PRQxRatv8VP8cegh0UAHlopLZk2Ah34zNTT5GJ4ms48tR8y6QoHvBYrIiYdAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEARYwfjfl4LxcXljzr5ABGJMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAwwQ5aph5deU7akEgECARCAO1Th9wJPmL7k1VCJxXkUm56iGo%2Fx1NZTIYoT%2BU%2FJ8RWqZU1offIaFSw6VVQYncLlyfRWpIh5MNrNbb3oAgAAAAAMAAAQAAAAAAAAAAAAAAAAAD2uoCBzjWW04brlQ%2BMYXwT%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKjZufjgaqJVb3Embvh%2FpNxT7zqtScQz9gQOyPLt6dJ6QALxO86Ucy9gJp3YIhp5q7d573OJBlJQFUJhJ7DUd5%2FJ60%3D&product=jira)**
2. Choose your Jira site and click **Install**. Review and accept the requested scopes (Jira work
   items, and read access to Teamwork Graph projects, teams and users).
3. In Jira, go to **Settings (⚙) → Apps → Ripple**. Leave this page open for Step 3.

## Step 2: Install Ripple Gate on Bitbucket

1. Open the Ripple Gate install link:
   **[Install Ripple Gate on Bitbucket](https://developer.atlassian.com/console/install/0714660c-88e4-4b45-970c-3d0e586e0e16?signature=AYABeH%2B4zdN3x5NrUOZLPSt%2BJuMAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBmaMTupMMXtMzCWS6kw730wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDEF9vKfcU8YZauVMMAIBEIA7EaJ7W%2B%2FF6EH0HjWc5i2HaNoC9XKrGkiZzWwHykWOxc7adKReaMf8LqZr3aWJmAXLMcgecs86rsjtH98AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH3YyiRNYRujcEt26C%2FGxC0AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMr72fyjPO1oCRfhcrAgEQgDt4KeiaBBNX9cRUpGzU%2BKejI6Wjhom3fAkmVJw1ryaj3zin7YwSSxWgla%2BO62oMM%2BZ13N2jwHCiRK9F7gAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAQn0AHBdmnxVOPR0UrSZqncAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz6qx7JagK75uOuVk4CARCAOz8q2qTMhx8MUcxAQUXzs7uyWhThXMZgiz%2BewYU72teZladAbd%2FgGjQ5n4AmnZo7c7Jswrny0yha%2B36VAgAAAAAMAAAQAAAAAAAAAAAAAAAAALye88aITVHww53MwnpKyKf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJjn1HJdkA8U1NHivbK8WoaJ3IWbacd629TN2OIxXb7cnZRJTyr57yYiFxXHeDGO%2BUsAWL%2F38qAxCKj7s9lA4cOZts%3D&product=bitbucket)**
2. Choose your Bitbucket workspace and click **Install**. Gate only reads pull requests and
   repositories.
3. Turn on the merge check. In Bitbucket go to **Workspace settings → Custom merge checks**, add
   **Ripple blast-radius gate** for your main branch, and mark it **Required**. Without
   **Required**, Ripple reports but does not block.

## Step 3: Pair Gate with Brain

Pairing creates the shared secret that every message between the two apps is signed with. It
takes one copy and one paste.

1. In **Jira → Settings → Apps → Ripple**, click **Generate pairing code** and **Copy** the
   connection string. It works once and expires after 15 minutes.
2. In **Bitbucket → Workspace settings → Forge Apps → Ripple**, paste it into **Connection
   string** and click **Pair**.
3. Bitbucket shows **Pairing Status: ACTIVE & VERIFIED**, and Jira shows **Status: ACTIVE**.

Optional, on the same Jira page under **Override settings**:
- **Issue type** for consent cards and override tickets: default **Task**. **Every downstream Jira
  project must have this issue type**, or no consent card can be created there and nobody in that
  space is notified.
- **Risk project**, **override status** and **risk officers**: only needed to try the override
  path. Leave them empty and nobody can override.

## Step 4: Verify the merge block (rule D3)

1. In a repository of the paired workspace, add `ripple.yml` at the root of the main branch, with
   your own Jira project keys:

   ```yaml
   service:
     id: demo-service
     jiraSpaceKey: PLAT
   downstream:
     - SECOPS
   ```

2. Create a branch and add a file under an auth path, for example `src/auth/token.ts`:

   ```ts
   export interface TokenPayload {
     sub: string;
     tenant: string;
   }
   ```

3. Open a pull request into the main branch. Within about 10 seconds the **Ripple — blast radius**
   panel on the pull request shows:
   - **Merge blocked**: analysis in progress, then
     **"0 of 1 downstream spaces signed. Waiting on SECOPS"**;
   - the owning team and who may sign;
   - an impact summary.

   The **Ripple blast-radius gate** check fails, and Bitbucket will not merge.
4. Confirm the rest of the behaviour:
   - **You cannot sign your own change.** The panel says *Authors can't sign their own change*.
   - **Someone else on the downstream team can.** They click **Sign off** in the panel, or
     **Approve & Sign** on the Jira consent card. The check then passes.
   - **A new commit resets everything.** After any push, even one byte, the sign-off no longer
     counts and the merge is blocked again until the new commit is signed.
   - **Harmless changes pass.** A pull request that only edits a README shows *Not gated* and
     merges normally.

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| Panel or merge check says Ripple is not paired | Step 3 not finished, or the code expired | Generate a new code in Jira and pair again |
| `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER` | No team or lead could be verified for a downstream project | Link a team to the project, or set a project lead |
| No consent card appears in one Jira project | That project lacks the configured issue type | Add the issue type to the project, or change **Issue type** in Ripple's Jira settings |
| Merge goes through despite a failing check | The check is not **Required** | Workspace settings → Custom merge checks → mark it **Required** |
| A Bitbucket settings page returns 403 | The workspace has IP allowlisting | Use an allowed network, or add your address in the workspace's access controls |

More detail: [README](README.md) · [Agent interface](docs/agents.md)

## Reprobase: Jira only (about 3 minutes)

Reprobase runs entirely inside Ripple Brain. No Bitbucket workspace, no pairing, nothing to
download or run locally.

Before you start:

- **A Jira project.** The Demo Lab files its tickets in a project where you can create issues. A
  brand-new Jira site has none: create one first (any template, about 30 seconds). With a single
  project, the Demo Lab picks it by itself.
- **"Allow access", once.** The Demo Lab lists your projects and creates the ticket as you, so Jira
  may ask you to allow Ripple Brain access the first time. Click **Allow**; it does not ask again.
- **No Reprobase Demo Lab under Apps?** Then the installed build is older than Reprobase (before 17 Dec). Update Ripple Brain under
  **Settings → Apps → Manage apps**, or use the
  [sandbox](README.md#sandbox-access) instead, where everything is already set up.

1. Install Ripple Brain on your Jira site (Step 1 above).
2. In Jira, open **Apps → Reprobase Demo Lab**.
3. **Break the store.** Pick a Ledgerly customer, tick some trouble (or press **Surprise me**, which
   keeps the bug hidden until it happens) and press **Pay**. When the payment breaks, Reprobase
   escalates it: the customer's ticket is created in Jira, linked to the customer, with the
   differences listed and personal data removed. If no project is picked yet, pick one and press
   **File in Jira**. Triggers are simulated, and labelled that way.
4. Press **Open … and press Reproduce**. In the Reprobase panel on the issue, press **Reproduce**
   once; the result appears after about 15 seconds, so there is no need to press it again.
   Reprobase replays the customer and shrinks 15 to 35 differences from a healthy customer down to
   the 3 that cause the bug, live. Each condition is tagged as hidden setup or a simulated trigger.
   The proof matrix shows that removing any one of them makes the bug go away, and the exposure count
   shows how many other customers share the same hidden setup.

   > **To open the Reprobase panel on an issue:** on a fresh install Jira does not show it yet.
   > Click the **Apps** button (the grid icon) next to the issue title, then select
   > **Reprobase capsule**.
5. Press **Run on 1.5**: the same capsule passes on the fixed build. **Run on 1.4** fails again.
6. Back in the Demo Lab, press **Ship the fix** next to the ticket. It ships only because the
   capsule passes on 1.5. The store now runs `1.4+PAY-1`: pay again with the same customer and the
   same trouble and it goes through. **Reset store to 1.4** (or **Reset demo**) brings the bug back.
7. Optional: **Break it another way** gives three different payment bugs (charged twice, wrong
   total, stuck on Processing). **Seed demo** and the **Tenant Builder** further down the page cover
   Ledgerly's approval and export bugs.

Ledgerly is a simulated invoicing SaaS with 200 customers; every result comes from really running
it, and no AI model decides any result.

### If something looks wrong

| What you see | Cause | Fix |
|---|---|---|
| No **Reprobase Demo Lab** under **Apps** | The installed build is older than Reprobase | Use the [sandbox](README.md#sandbox-access), where everything is set up |
| The Project list is empty, or says Jira did not list your projects | No project where you can create issues, or Jira's "Allow access" was not accepted | Create a project (or ask for **Create issues**), click **Allow** if Jira asks, then reload |
| The panel asks **Which customer reported this?** | The issue was not filed by the Demo Lab, so no customer is linked | Pick a customer and press **Link customer**, or break the store in the Demo Lab and open that ticket |
| The panel says **Still running** | The run is still in the queue | Wait a few seconds and reload the page; there is no need to press Reproduce again |
| **Reprobase could not be reached** | A request to the app failed | Press **Retry** |
| No Rovo on your site | Rovo is optional | Everything above works without it; only the Rovo actions need it |

Anything else: open an issue at <https://github.com/JWHaan/Ripple/issues>.

### Without a Jira site

Anyone can run the same Demo Lab, and the sign-off board, against an in-memory Jira and Bitbucket
on their own machine. Needs Node 24 or newer; on an older Node the commands below stop and say so.

```bash
npm ci
npm run demo   # then open http://localhost:5173/demo-lab/ and http://localhost:5180/board
```

`npm run demo` starts both previews and prints their addresses; Ctrl+C stops both. The full
click-through is in [docs/run-the-demo.md](docs/run-the-demo.md).

Locally the developer's side is a real terminal step. After pressing Reproduce on a ticket, run
this in a second terminal:

```bash
npm run demo:fix -- SUP-1
```

It runs the `reprobase` CLI on the ticket's capsule against the code at this checkout. When the
capsule passes and **Alex (lead engineer, code owner)** is signed in on the Demo Lab (the default),
the fix ships to the preview store, and the same order stops breaking until you reset. Signed in
as Jamie, it shows the capsule passing and refuses to ship: only the code owner can.
`npm run demo:fix -- SUP-1 --build 1.4` shows the capsule still failing on the old code, and
nothing ships.
