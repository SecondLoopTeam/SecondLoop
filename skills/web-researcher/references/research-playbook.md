# Research playbook

Use this when you need more detail on capturing evidence from a site. The full tool schemas
and current parameters are in the tool descriptions provided by the browser MCP server;
this file only covers the general strategy.

## Stay on the page that already shows the answer

Pricing grids, feature lists, docs sidebars and comparison tables usually show everything
the objective asks for. Extract and summarize directly from that page and cite it. Do not
open every linked item; at most spot-check one item to confirm a field's meaning.

## Capture modes

- `browser_extract` with `text` or `markdown` — headings, feature copy, prose sections.
- `browser_extract` with `table_json` — real HTML pricing/comparison tables.
- `browser_extract` with `links` — navigation lists, docs sidebars, index pages.
- `browser_extract` with `cards` — repeated items on a list/feed/grid. Each card carries
  `title`/`href`/`text`/`metrics`; `metrics[].label` comes only from page semantics, and
  `label: null` means the page gave no name. Infer meaning from the objective and from
  consistency across cards; never invent site-specific meaning.

## Paging and loading

- Use `browser_scroll` for long pages or lazy lists; stop once the page stops growing or
  you have enough evidence for the objective.
- Prefer a page's own "next" control over opening individual entries.
- Do not call `browser_extract` again on unchanged content; extract once after the page
  settles.

## Citations

Record every page you actually read as a citation (`url` + `title`). Findings must point to
the page that supports them; a list or pricing page you extracted counts as opened and
cited. Never cite a URL you did not load in this run.
