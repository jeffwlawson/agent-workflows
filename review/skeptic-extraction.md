Emit a single `<output>` block as the last thing in your response.

Do not change files. Do not run commands. Do not include any text outside the `<output>` block.

The block holds one JSON object with one field, `rulings`: one entry per candidate id you were
handed, each with:

- `id`: the candidate's id, exactly as it was given (`c1`, `c2`, ...).
- `ruling`: `keep` or `drop`.
- `reason`: for a `drop`, what you checked that makes the finding false, naming the file and line
  of the caller, guard, type, test or check result. A `drop` with no reason is read as `keep`. For
  a `keep`, leave it out.

No other field is read: a ruling cannot change a finding's severity, text or anchor.

```
<output>
{
  "rulings": [
    { "id": "c1", "ruling": "keep" },
    { "id": "c2", "ruling": "drop", "reason": "`src/parse.ts:40` returns early on an empty input, so the case at `src/parse.ts:52` is never reached; `tests/parse.test.ts` covers it and passes." }
  ]
}
</output>
```
