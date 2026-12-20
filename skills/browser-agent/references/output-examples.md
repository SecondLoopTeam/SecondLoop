# Output examples

## `/workspace/output/report.json`

```json
{
  "target": "https://example.com/pricing",
  "summary": "One paragraph describing what was done and what was found.",
  "findings": [
    {
      "topic": "pricing",
      "detail": "Free tier up to 3 projects; Pro is $20/mo.",
      "source": "https://example.com/pricing"
    }
  ],
  "citations": [
    { "url": "https://example.com/pricing", "title": "Pricing" }
  ]
}
```

## `/workspace/output/report.md`

```markdown
# Report

Short intro describing the task and what was found.

## Findings

- **pricing** — Free tier up to 3 projects; Pro is $20/mo.
- **features** — ...

## Sources

- [Pricing](https://example.com/pricing)
```

## `/workspace/output/manifest.json`

```json
{
  "schemaVersion": 1,
  "summary": "Short summary of the result and sources.",
  "artifacts": [
    { "relativePath": "report.json", "type": "json", "mimeType": "application/json" },
    { "relativePath": "report.md", "type": "markdown", "mimeType": "text/markdown" }
  ]
}
```

`schemaVersion` and `summary` are required: the validator rejects a manifest without them,
so leaving them out costs a whole extra turn on the first run.
