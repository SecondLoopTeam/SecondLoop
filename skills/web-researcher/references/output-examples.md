# Output examples

## `/workspace/output/report.json`

```json
{
  "target": "https://example.com",
  "summary": "One paragraph: what this site/product is and who it is for.",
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
# Research brief

Short intro describing the site/product and who it is for.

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
  "summary": "Pricing and positioning notes for the three competitors, with sources.",
  "artifacts": [
    { "relativePath": "report.json", "type": "json", "mimeType": "application/json" },
    { "relativePath": "report.md", "type": "markdown", "mimeType": "text/markdown" }
  ]
}
```

`schemaVersion` and `summary` are required: the validator rejects a manifest without them,
so leaving them out costs a whole extra turn on the first run.
