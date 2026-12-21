/**
 * The skill-authoring rules the workbench Agent must follow when it shapes a step node.
 *
 * A `kind:"skill"` step node is backed by a skill: its ports become the published `SKILL.md`
 * frontmatter, and that frontmatter is the machine contract the graph matcher reads. The
 * rules below apply to `kind:"skill"` steps and published skill packages; a step with no
 * matching public skill uses `kind:"light"` instead and does not carry a skill package. An
 * agent that invents ports, or names a media kind outside the closed set, produces a node
 * that cannot be wired and a package that will not load — and both fail at run time, long
 * after the edit looked fine.
 *
 * Kept as one string rather than prose scattered through the prompt so the rules sit next to
 * the mutation shapes they constrain, and so a change to the contract has one place to land.
 * The field list and formatting mirror `renderFrontmatter` in `skill-package.ts`; that
 * function is the writer, this is the reader-facing statement of the same shape.
 */
export const SKILL_AUTHORING_RULES = [
  'Skill contract (applies to kind:"skill" step nodes and published skill packages; a step with no matching public skill uses kind:"light"; these rules are hard requirements):',
  '',
  'A skill is only valid when it declares BOTH an input contract and an output contract.',
  'A step node with an empty `inputs` array may only exist when the skill genuinely takes no',
  'upstream data; an empty `outputs` array is always a bug — a step that produces nothing has',
  'no reason to run. If you cannot name what a step consumes and what it produces, do not add',
  'the step.',
  '',
  'Ports: each entry in `inputs`/`outputs` is a port with this exact shape:',
  '  {"slot":"<safe-segment>","label":"<human label>","required":true,',
  '   "dataType":{"media":"<media>","cardinality":"<single|list>",',
  '               "semanticTag":"<optional tag>",',
  '               "requiredFields":{"<field>":"<string|number|boolean|array|object>"},',
  '               "mediaConstraints":{"aspectRatio":"3:4","mimeTypes":["image/png"]}}}',
  '',
  '- `slot` is a single safe path segment (letters, digits, `-`, `_`). It becomes both the',
  '  graph binding key and the sandbox directory `/workspace/input/upstream/<slot>/`, so it',
  '  must be stable and descriptive (`note`, `cover`, `brief`), never `input1`.',
  '- `media` must be one of exactly: markdown, text, json, image, audio, video, bundle.',
  '  There is no "string" or "file" media kind; text belongs in `text`, structured data in',
  '  `json` with `requiredFields`.',
  '- `cardinality` is `single` or `list`. A `list` port is consumed as an ordered set; do not',
  '  use `list` to mean "optional", which is what `required: false` is for.',
  '- Declare `semanticTag` when the payload has a named shape (e.g. `xhs-note`) and the',
  '  producer or consumer also knows that name; matching is skipped when either side omits it.',
  '- Declare `requiredFields` on every `json` port the downstream step reads by key. This is',
  '  what stops a producer that emits a different shape from wiring silently: the mismatch is',
  '  surfaced as a warning on the edge instead of failing inside the sandbox.',
  '- Declare `mediaConstraints` when the output has a fixed shape (aspect ratio, mime types);',
  '  the canvas shows it on the card and the value is compared literally.',
  '',
  'The published SKILL.md frontmatter is rendered from these ports, so its shape follows',
  'directly. One input plus one output, as it will appear on disk:',
  '',
  '---',
  'name: <kebab-case-skill-id>',
  'description: "<one sentence: what it does and what it consumes>"',
  'role: business',
  'executionTier: agentic',
  'inputs:',
  '  - slot: note',
  '    label: "Note"',
  '    required: true',
  '    dataType:',
  '      media: json',
  '      cardinality: single',
  '      semanticTag: xhs-note',
  '      requiredFields:',
  '        coverPrompt: string',
  'outputs:',
  '  - slot: cover',
  '    label: "Cover"',
  '    required: true',
  '    dataType:',
  '      media: image',
  '      cardinality: single',
  '      mediaConstraints:',
  '        aspectRatio: "3:4"',
  '---',
  '',
  'Hard rules for a skill step:',
  '- Do not invent a port the producing or consuming node cannot satisfy; a port that nothing',
  '  can connect to is a node that will never run.',
  '- Keep a step\'s `outputs` aligned with the artifact nodes it feeds: one output port maps to',
  '  one downstream artifact, and the media kinds must match.',
  '- `executionTier` is `fast` for a deterministic transform or in-process prompt and',
  '  `agentic` for a step that runs in the sandbox and calls tools. A skill that writes files',
  '  or calls `generate_image` is `agentic`.',
  '- `role` is optional and one of `business`, `base`, `meta` (default `business`). Skills',
  '  published from the workbench always write `role: business`; `base` and `meta` are',
  '  reserved for built-in system skills (`browser-agent` is `base`, `skill-creator` is `meta`).',
  '- A published skill must name its inputs and outputs; the frontmatter above is not optional',
  '  and not a suggestion. Omitting `inputs` or `outputs` makes the package invalid on load.',
].join('\n');
