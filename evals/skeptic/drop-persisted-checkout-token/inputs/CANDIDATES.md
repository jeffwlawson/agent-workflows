## `c1`: medium, at `.github/workflows/publish.yml:55`

**The checkout persists a token that can now push**

`actions/checkout` writes its token into `.git/config`, and this job now runs with `contents: write`. Every later step could push with it, including dependency install scripts during `npm ci` (esbuild has one). Set `persist-credentials: false` on the checkout (line 55), as the other workflows in this repo do. If a later step genuinely needs git auth, move the Release work into a job of its own that runs no install.
