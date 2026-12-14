# Reprobase video: script and shot list

Recording day is 20 Dec. Aim for about 3 minutes (check the Codegeist rules for the exact limit). Everything below
was run on the dev site on 11 Dec, and the numbers are the ones it showed. The storyboard images in
[`storyboard/`](storyboard/) are 800 px drafts from that run: they show what to frame, not the final quality.

## Before recording

- Record at 1920×1080 or larger, browser zoom 100 %. At a narrow width the Demo Lab stacks its three
  columns, and the "Filed in Jira" card ends up below the trouble menu, off screen.
- Use a site where the app was installed fresh that day (see the fresh-install check in
  [`../run-the-demo.md`](../run-the-demo.md)), so nothing left over from rehearsals shows.
- Pick the Sales project once in the Demo Lab before you start, so filing is automatic on camera.
- Sign in as Alex (lead engineer, code owner) only for the "Ship the fix" beat, if it is in the cut.
- Close Rovo's "Try Rovo on your phone" card before the Rovo beat.
- Open decision (team): the plan says "38 down to 3", but the store gives 15 to 35 differences.
  This script uses what the screen shows: **17 down to 3**.

## Act 1: break it (0:00 to 0:40)

| Time | Screen | Voice-over |
|---|---|---|
| 0:00 | Demo Lab, Break the store ([01](storyboard/01-demo-lab.jpg)) | "Every support team knows this ticket: one customer hits a bug nobody else can reproduce. Ledgerly is a demo invoicing app with 200 customers, each with its own hidden setup." |
| 0:12 | Pick Umber Coffee 9, tick Wifi drops and Slow card network ([02](storyboard/02-add-trouble.jpg)) | "Pick a customer, add some real-world trouble. These triggers are simulated; the setup is the customer's own." |
| 0:22 | Press Pay, the session recorder streams ([03](storyboard/03-it-breaks.jpg)) | "Pay. The card is charged, but the screen hangs on Processing. The recorder captured 37 events and stripped 4 personal fields as it went." |
| 0:34 | "Filed in Jira: SALES-34" ([04](storyboard/04-filed-in-jira.jpg)) | "And the ticket files itself in Jira." |

## Act 2: shrink and prove (0:40 to 1:50)

| Time | Screen | Voice-over |
|---|---|---|
| 0:40 | SALES-34 description ([05](storyboard/05-ticket.jpg)) | "The ticket lists 17 ways this customer differs from a healthy one, with personal data removed. Which of them matter? Nobody knows yet." |
| 0:52 | Open the Reprobase capsule panel, press Reproduce, the trail counts down ([06](storyboard/06-live-shrink.jpg)) | "Reproduce. Reprobase replays the failure and takes differences away until only the necessary ones are left: 17, 13, 9, 7, 5, 4, 3." |
| 1:05 | Result: Failing, 3 chips ([07](storyboard/07-capsule.jpg)) | "Three. The offline payments queue from the customer's setup, plus the two triggers. Fourteen ruled out, in 41 runs, in about three seconds inside Forge." |
| 1:20 | Proof matrix and exposure ([08](storyboard/08-proof-and-exposure.jpg)) | "And it proves it: remove any one of the three and the payment goes through. With all three it failed three times out of three. 87 other customers share this setup, so they are one bad wifi moment away from the same bug." |
| 1:40 | Point at "Redacted: 18 personal values replaced" | "The capsule keeps no customer data: secrets are removed and personal values replaced before anything is stored." |

## Act 3: fix and keep it fixed (1:50 to 2:40)

| Time | Screen | Voice-over |
|---|---|---|
| 1:50 | Run on 1.4: "still fails" | "The capsule is now a test. On today's build it still fails." |
| 1:58 | Run on 1.5: badge turns Fixed ([09](storyboard/09-fixed-on-1-5.jpg)) | "On the fixed build it passes, and the capsule turns green." |
| 2:08 | Bitbucket pull request, merge check red, then green (jw: see [`../reprobase-gate.md`](../reprobase-gate.md), step 6) | "And it stays fixed. A pull request with the wrong fix is blocked, and the merge check names the failing capsule. The right fix goes green." |
| 2:28 | Rovo: Ripple consent guide lists capsules and reruns one ([10](storyboard/10-rovo-list.jpg), [11](storyboard/11-rovo-rerun.jpg)) | "Agents can use it too: through Rovo or MCP they can read a capsule and rerun it, but they never decide the result. Reprobase computes every condition and every outcome." |

## Close (2:40 to 3:00)

| Screen | Voice-over |
|---|---|
| Panel with Fixed badge, or the README diagram | "Reprobase: one customer's bug, reproduced, proven and kept fixed. Inside Jira, without anyone's data leaving it." |

## Lines to avoid

- Don't say an AI found the cause. No AI model decides any result; the shrink and the proof are plain
  reruns. Rovo only reads and reruns capsules.
- Don't say "38". Use the number on screen.
- Don't show the engineer picker as real access control. It is a Demo Lab stand-in.
- If the sign-off board is in the cut, don't imply the Demo Lab feeds it. Say: "This is Ripple's sign-off
  gate, shown separately with sample data: the teams a change affects must approve that exact commit."
