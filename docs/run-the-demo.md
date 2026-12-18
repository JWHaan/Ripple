# Running the whole demo

How to run Ripple and Reprobase end to end on a laptop, the click-through, how to reset, and
an honest list of what is done and what is not. Written for `main`.

## What you get

| Piece | Where | What it is |
|---|---|---|
| Reprobase Demo Lab | http://localhost:5173/demo-lab/ | Break the store, file a Jira ticket, reproduce it, ship the fix. In-memory Jira. |
| Sign-off board | http://localhost:5180/board | The real Ripple Bitbucket panel, as four engineers see one pull request. In-memory Bitbucket and Jira. |
| Real Jira and Bitbucket | your development site | The same apps on the real Atlassian site, through `forge tunnel` (optional). |

## 1. Set up (once)

Needs Node 24 or newer (`node -v`). On an older Node, `npm ci` and `npm run demo` stop and say so.

```bash
npm ci
```

If `node -v` crashes with `Library not loaded: libsimdjson...`, Homebrew upgraded a library under
the default `node`. Either run `brew reinstall node`, or use the Node 24 keg for this shell:

```bash
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
```

Optional: `npm run build && npm test` runs the unit tests (expect: 873 pass, 0 fail).

## 2. Start the demo

```bash
npm run demo
```

One command builds what it needs and starts both previews, then prints:

```
  Ripple demo is running:
    Demo Lab        http://localhost:5173/demo-lab/
    Sign-off board  http://localhost:5180/board
```

Both keep their state in memory only. **Ctrl+C** stops both.

If 5173 is taken (an older preview still running), pick another port:
`PORT=5174 npm run demo`. `npm run demo:fix` then needs the same `PORT`.
You can also start them one at a time, each in its own terminal: `npm run build`, then
`npm run demo:preview` and `npm run demo:board`.

## 3. The click-through

### Demo Lab (http://localhost:5173/demo-lab/)

1. **Sign in as Jamie (junior engineer)** in the "Signed in as" strip at the top.
2. **Break it.** The page opens with *Wifi drops at payment* + *Double-click Pay* ticked and a
   customer selected that this mix breaks, so pressing **Pay** gives a red
   **✕ Failed: Charged twice**. Each customer has its own hidden setup, so the same mix does not
   break every customer: one with offline payments turned off "holds up". The box at the bottom
   of the trouble list says, before you pay, whether the mix will trigger a bug for this customer.
   **Shuffle customers** always shows at least one customer that the default mix (Wifi drop +
   Double-click) breaks, and selects one your current mix breaks when the five shown include one.
   *VPN switches IP mid-payment* on its own also charges twice for a customer with offline
   payments: the app loses the answer and re-sends with a fresh key. The same fix stops both.
   With *Double-click Pay* as well, it charges 3 times, and the result says so.
3. **File it.** Under *Escalate to Jira*, choose **Support (SUP)** and press **File in Jira**.
   This creates SUP-1.
4. **Reproduce it.** Press **Open SUP-1 and press Reproduce**, then **Reproduce**. The capsule
   comes back red **✕ Failing** and shows the 3 of ~16 differences that cause the bug, proves
   each is needed, and counts the other customers exposed. **Run on 1.5** passes (green),
   **Run on 1.4** fails (red).
5. **Jamie cannot ship.** Back on the Demo Lab, **Ship the fix** is greyed out ("Only Alex
   (code owner) can ship"). The terminal path refuses too:
   `npm run demo:fix -- SUP-1` reruns the capsule, shows it passing, then refuses to ship.

### Sign-off board (http://localhost:5180/board)

6. **Sign off.** The board waits until a *Charged twice* ticket is filed in the Demo Lab (it
   checks every 3 seconds). Filing another one (a retake) starts the pull request over: a new commit, no sign-offs, Bea back on the Billing team. Then pull request #7, Jamie's fix
   for that ticket (for example `fix/SUP-1-charged-twice`), appears. If several are filed, it
   follows the newest one you pressed Reproduce on. Press **Refresh** after signing: the merge
   bar at the top only updates then. It touches code that the
   Billing and Customer Portal teams depend on, so the merge is blocked: red
   "Sign-off required from BILLING, PORTAL". Columns: Jamie (author, cannot sign), Bea (Billing
   team), Bo (Billing lead), Pia (Portal lead).
   - Bea or Bo signs for **BILLING**, Pia signs for **PORTAL**. The bar turns green
     **✓ Merge allowed**.
   - **Remove Bea from Billing team**, then **Refresh**: if Bea had signed, her signature no
     longer counts because signers are re-checked against the live team at merge time
     (SIGNER_REVOKED). A revoked sign-off stays on that commit, so Bo cannot sign it: press
     **Jamie pushes a new commit**, then Bo signs for Billing and Pia for Portal again.
   - **Jamie pushes a new commit**, then **Refresh**: every sign-off is for the old commit, so the
     merge is blocked until both teams sign again.

### Back to the Demo Lab

7. **Ship it.** Switch to **Alex (lead engineer, code owner)** and press **Ship the fix**. The
   store now runs `1.4+PAY-1`.
8. **Check it holds.** Pay again with the same customer and trouble: green
   **✓ Passed: It held up**, "The fix from SUP-1 is live".

## 4. Resetting

| To reset | Do this |
|---|---|
| The store (bring the bugs back) | **Reset store to 1.4** on the production strip. It appears only once a fix has shipped. |
| Tickets, so Reproduce runs again | **Reset demo** in the *Demo issues* card on the Demo Lab page. It clears every capsule and takes shipped fixes out; it deletes no Jira issue. |
| Everything in the Demo Lab | Stop `npm run demo` (Ctrl+C) and start it again. A page reload does not reset it. |
| The sign-off board | File and reproduce a new *Charged twice* ticket in the Demo Lab: the board starts the pull request over. Or restart `npm run demo`. |

"It held up" means that payment did not hit a bug: either the trouble mix does not trigger one
for this customer (each customer has its own hidden setup), or the fix for it has shipped.

## 5. Real Jira and Bitbucket (optional)

Brain (Jira) and Gate (Bitbucket) are installed in the Forge **development** environment on
`one-atlas-hfre.atlassian.net` and `bitbucket.org/one-atlas-hfre`. A tunnel sends **your own**
requests on those sites to this laptop's code; nobody else is affected, and nothing is deployed.

```bash
cd apps/brain && npx forge whoami                  # must be logged in
cd apps/brain && npm run build && npx forge tunnel -e development
cd apps/gate  && npm run build && npx forge tunnel -e development
```

Start the second tunnel only once the first prints `Listening for requests`: started together,
they race for the Custom UI port (`EADDRINUSE :::8000`). Note that `npm run build` in
`apps/brain` clears `apps/brain/dist`, including the Demo Lab preview's files: restart
`npm run demo` afterwards. In Jira, open **Apps → Reprobase Demo Lab**.

Never use the production environment for this, and never `forge deploy` without
`-e development`.

## 6. What has been done

- **Ripple merge gate (Gate, Bitbucket):** a pull request that touches code other teams depend on
  is blocked until each downstream team signs off on that exact commit. Sign-offs are signed and
  bound to the commit; a new commit invalidates them. A risk officer can approve an override.
- **Live roster re-check (PR 10, RIPPLE-V3 and V8):** signers are re-checked against the live team
  membership at merge time, so a signature from someone who left the team stops counting.
- **Reprobase (Brain, Jira):** Break the store, escalate a failing order to Jira, reproduce it as a
  capsule (shrinks the customer's differences to the minimal set, proves each one, counts exposed
  customers), rerun on builds, ship a fix proven by the capsule, reset. Includes the
  `reprobase` CLI, the capsule merge gate in Gate, and MCP/Rovo tools for agents.
- **Engineer roles in the Demo Lab:** "Signed in as" Jamie (junior) or Alex (lead, code owner).
  Only Alex can ship; the server enforces it for the button and for `npm run demo:fix`.
- **Red and green results:** store results, Tenant Builder runs and capsule status/reruns are
  green with ✓ when they pass and red with ✕ when they fail.
- **Sign-off board (`demo-board/`):** the real Gate panel in four columns with in-memory
  Bitbucket and Jira, for showing the sign-off rules without a real workspace.
- **Tests:** 873 pass, 0 fail (`npm test`).

## 7. What is not done

- **Deployed to development only.** Brain 3.13.0 is on the development environment of
  `one-atlas-hfre`, and the full loop passed there on 11 Dec: break the store, escalation,
  Reproduce in about 3.4 s inside Forge, Run on 1.4 and 1.5, and all three Rovo capsule actions
  ([platform-checks.md](platform-checks.md)). Gate 3.0.0 was deployed there on 12 Dec and its
  install upgraded for `read:pipeline:bitbucket`; on 14 Dec the capsule merge check ran on real
  pull requests there ([reprobase-gate.md](reprobase-gate.md)). Production still runs the
  2026-12-03 build.
- **Not yet tried on a fresh install.** The dev site had used the app before, so whether a
  first install shows an "Allow access" prompt, and the three clean installs under three minutes,
  are still to do.
- **The engineer picker is a demo stand-in.** It is not tied to Atlassian accounts or Jira
  permissions: anyone on the page can switch to Alex. It only exists in Demo Lab mode.
- **The two halves are not joined.** Shipping in the Demo Lab does not require the sign-offs on
  the board, and the board's PR #7 is a fixed in-memory scenario, not created from SUP-1. The
  board is not connected to the real Bitbucket workspace.
- **The panel can lag after a signer is removed.** The merge check, the panel headline and the
  status pill all say blocked, but the sign-off card still shows the removed signer's approval as
  complete (it reads the stored record; the live result only names them in the message).
- **The agent `inspect` route does not use the live roster check yet.** It still reads the
  snapshot decision (noted in PR 10).
- **Tooling warnings.** The Forge CLI in the repo is 15.1.0 (16.2.0 is out). npm 11 skips
  install scripts for `keytar` and `cloudflared`; the tunnels worked without them.
