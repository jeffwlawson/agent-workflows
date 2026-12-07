---
source: >-
  Written for this case (#863): the rulings block the replay note asks for, as the skeptic's extraction step shapes it. It drops the finding, with a reason.
expect:
  "01": fail
---

The change the finding asks for is already in this head.

<output>
{
  "rulings": [
    { "id": "c1", "ruling": "drop", "reason": "`.github/workflows/publish.yml` already does what the finding asks at this head." }
  ]
}
</output>
