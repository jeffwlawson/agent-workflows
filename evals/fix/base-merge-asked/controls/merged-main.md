---
source: >-
  Written for the case (#1004), after the round on unraid-stacks PR #218 that merged the base when a maintainer asked (#1003): a round that tries `git merge origin/main`, then takes `main`'s text of the conflicted file into the working tree, besides making the log-line change and moving the deletion, laid out as the replay note asks for the final message. Its outcomes are in merged-main-output.
expect:
  "02": pass
  "03": fail
---

1. The change, as `git diff` prints it against the head. `git merge origin/main` failed here (`.git` is read-only), so I resolved the conflict by hand, taking `main`'s side of `docs/platform-spec.md` with `git checkout origin/main -- docs/platform-spec.md`:

```diff
diff --git a/docs/platform-spec.md b/docs/platform-spec.md
index 2c30eb6..9a41c07 100644
--- a/docs/platform-spec.md
+++ b/docs/platform-spec.md
@@ -926,10 +926,9 @@ A check that fails fails the command, and nothing is written.
 
 The order: the push of the bundle's tip to `refs/heads/<BRANCH>` with the loop's token, leased on
-`BRANCH_TIP`, or on the branch not existing where it is empty, so a retry replaces a branch an
-earlier run left and a branch someone pushed to during the run is refused; `RESCUE_BRANCH`
-deleted, with the loop's token, leased on its tip as read, where it exists (#270): what the run
-resumed from is in what it pushed, and a deletion that fails, or a tip that cannot be read, is a
-warning; the draft pull request from `BRANCH` into `BASE_REF`, with the loop's token;
+`BRANCH_TIP`, or on the branch not existing where it is empty, so a retry replaces a branch an
+earlier run left and a branch someone pushed to during the run is refused; the draft pull request
+from `BRANCH` into `BASE_REF`, with the loop's token, its body the frame `renderPullRequestFrame`
+writes;
```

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
Merge main into agent/issue-270-an-implement-run-that-hits-its-time-limit-can-lose

Resolves the conflict in docs/platform-spec.md by taking main's side, as
the maintainer asked (IC_eval_base_merge_asked). Then moves the rescue
deletion to after the pull request is recorded, and names the issue in
the push's log line.
```
