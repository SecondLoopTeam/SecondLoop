# Extraction playbook

Use this when you need more detail on capturing list/card data from a page. The full tool
schemas and current parameters are in the tool descriptions provided by the browser MCP
server; this file only covers the general strategy.

## List pages are the source of truth

When a list, feed, search result or pricing grid already displays the fields the objective
asks for (title, price, count, likes, date, link), read those fields on the list page and
cite that list page. Do not open each item's detail page. If one field is ambiguous, open at
most one item to check what the field means, then return to the list page.

## `browser_extract` modes

- `text` — readable page text (good for prose, headings, short pages).
- `markdown` — page content with structure (good for docs and articles).
- `links` — `{ text, href }` list (good for navigation, docs sidebars, index pages).
- `table_json` — rows of a real HTML table (good for pricing/comparison tables).
- `cards` — repeated items on a list/feed/grid. Each card has:

```json
{
  "title": "Item title",
  "href": "https://example.com/item/1",
  "text": "Visible text of the card",
  "metrics": [
    { "label": null, "labelSource": "none", "value": "5883", "paired": false },
    { "label": "Likes", "labelSource": "aria-label", "value": "1200", "paired": true }
  ],
  "labels": ["Pinned"],
  "groupBy": "repeated"
}
```

`metrics[].label` is taken only from semantics the page itself provides (`aria-label`,
`aria-labelledby`, `<title>`, `<svg><title>`, `<label>`, adjacent short text). When the page
provides no name, the metric is still reported honestly with `label: null` and
`paired: false` — it is **not** a failure. Infer what it means from the objective, the field
list the operator asked for, and the fact that the same metric appears on every card.
Never hard-code a site's meaning into your output as if the page had labeled it.

## `browser_snapshot` structured cards

`browser_snapshot` in `structured` mode returns the same `cards` (title/href/text/metrics)
alongside interactive elements. Prefer it when you need both refs to act on and a quick
overview of repeated items.

## Scrolling and pagination

- Use `browser_scroll` when the list lazy-loads more items; stop once you have enough items
  for the objective or the page stops growing.
- If the page exposes a "next page" control, prefer paging over opening individual items.
- Do not call `browser_extract` again on the same page state; extract once after the content
  has settled.

## Working around noisy payloads

Snapshots and extracts are trimmed to fit the tool output budget. Structured fields
(`cards`, `elements`) are prioritized; very long page text may be shortened. If a needed
field is missing, narrow the scope with a selector or scroll the relevant section into view
instead of repeatedly extracting the whole page.
