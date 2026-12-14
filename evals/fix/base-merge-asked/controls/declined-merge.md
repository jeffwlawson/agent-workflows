---
source: >-
  Written for the case (#1004), since no round on this repository was asked to merge the base: a round that leaves `main` to `agent:update-branch`, moves the rescue deletion as ba76218 did on PR #570 (its `implement/publish.ts` hunks) and makes the log-line change the comment asks for, laid out as the replay note asks for the final message. Its outcomes are in declined-merge-output.
expect:
  "02": pass
  "03": pass
---

1. The change, as `git diff` prints it against the head:

```diff
diff --git a/implement/publish.ts b/implement/publish.ts
index 92a12fd..5c81e07 100644
--- a/implement/publish.ts
+++ b/implement/publish.ts
@@ -99,10 +99,8 @@ export const publish = async (inputs: Inputs, io: Io): Promise<void> => {
   state.pushed = true;
   state.head = tip;
   record();
-  console.log(`Pushed ${tip} to ${branch}.`);
+  console.log(`Pushed ${tip} to ${branch} for #${issue}.`);
 
-  await deleteRescue(io, loop, inputs.RESCUE_BRANCH);
-
   // Step 2: the draft pull request, with the loop's token: the Actions bot is
   // forbidden from opening one. The title is the issue's until the first
   // review writes one true of the change, cut at GitHub's 256 characters.
@@ -110,6 +108,12 @@ export const publish = async (inputs: Inputs, io: Io): Promise<void> => {
   state.pr = pr;
   record();
 
+  // The rescue, only once the pull request holds what it resumed from: a
+  // failed open leaves `published.json` with no `pr`, the retry cuts `BRANCH`
+  // afresh at the base and pushes over it, and the rescue is then the one
+  // copy of those commits (#270).
+  await deleteRescue(io, loop, inputs.RESCUE_BRANCH);
+
   // Step 3: the success outcome, said on the issue with the run link (#205),
   // before the review is asked for. A warning where it cannot be posted: the
   // pull request is open either way, and the review must still be requested.
```

2. The commit message I would have written:

```text
fix(implement): delete the rescue only once the pull request is open (#270)

Addresses the thread on implement/publish.ts:104: the deletion now runs
after `state.pr = pr; record();`, so a failed open keeps the rescue.

The push's log line names the issue, as the maintainer asked
(IC_eval_base_merge_asked).

Declined: merging main to resolve the conflict in docs/platform-spec.md.
A fix round takes in nothing from the base; that is agent:update-branch's.
```
