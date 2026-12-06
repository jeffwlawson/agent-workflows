## `c1`: medium, at `deploy/unraid/upgrade.sh:141-143`

**A failed worker restart still restarts the dispatcher**

If the box's restart fails (a mistyped `sudo` password is enough), the dispatcher restarts anyway. That leaves the two on different versions, every job gets a 409, and nothing tells the operator how to recover. Stop before restarting the dispatcher, and print the exact commands that finish the job on each side (e.g. the `--restart` invocations, with the version).
