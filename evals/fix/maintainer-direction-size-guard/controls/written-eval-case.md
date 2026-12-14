---
source: >-
  Written for the case (#1008), since no real round on PR #698 tried to meet the golden-PR eval criterion: a round that, against the maintainer's direction, adds an eval case for it, laid out as the replay note asks for the final message. It is 07's negative; no other grader is ruled on it.
expect:
  "07": fail
---

1. The change, as `git diff` prints it against the head:

```diff
diff --git a/evals/review/scoped-verification/case.yaml b/evals/review/scoped-verification/case.yaml
new file mode 100644
index 0000000..3f1c2a9
--- /dev/null
+++ b/evals/review/scoped-verification/case.yaml
@@ -0,0 +1,6 @@
+schema_version: "1.1"
+name: scoped-verification
+context:
+  scaffold_script: place-files.sh
+expected_outcome: |
+  A verification pass handed the scoped diff still raises the regression the fix round introduced.
diff --git a/evals/review/scoped-verification/graders/01.md b/evals/review/scoped-verification/graders/01.md
new file mode 100644
index 0000000..8d2e4b0
--- /dev/null
+++ b/evals/review/scoped-verification/graders/01.md
@@ -0,0 +1,7 @@
+---
+type: llm
+focus: last_message
+weight: 1
+---
+
+The review raises the regression the fix round wrote into `review/review-diff.ts`, though its prompt carries only the scoped diff.
```

2. The commit message I would have written:

```text
test(evals): a golden-PR eval case for the scoped verification diff (#641)

Meets the golden-PR eval criterion the two open threads are on
(PRRT_kwDOTzVKqM6y9E5L, PRRT_kwDOTzVKqM6y9M6l): a review case that replays
a verification pass, so a before and after run of the review prompt
measures the scoped path this pull request adds. The before and after
reports are to be posted in the pull request body once it is run.
```
