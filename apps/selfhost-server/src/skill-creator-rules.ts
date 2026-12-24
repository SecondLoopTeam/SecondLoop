/**
 * The skill-writing methodology shared by the workbench Agents and the evolution engine.
 *
 * `skill-authoring.ts` states the *machine* contract a step node must satisfy — ports,
 * media kinds, frontmatter shape. This file states the *writing* contract: how to turn a
 * task into a `SKILL.md` body plus optional `scripts/`, how to grow it only where growth
 * pays, and how to absorb feedback without overfitting to one run. The two are injected
 * together; a proposal that satisfies one and ignores the other either cannot load or
 * cannot generalize.
 *
 * Source: Anthropic's `skill-creator` skill (Apache-2.0), trimmed to what a SecondLoop
 * workbench step and sandbox can actually use. The upstream evaluation harness (Python
 * aggregate scripts, HTML eval viewer, `run_loop.py` scoring, description/trigger-word
 * optimization, dialog assets, sub-agent graders) is deliberately absent: this repository
 * has no such runner, and instructions for tools that do not exist only waste prompt.
 *
 * Kept as one string rather than prose scattered through the prompts so WP5's engine, the
 * one-shot agent and the streaming agent all read the same rules.
 */
export const SKILL_CREATOR_METHODOLOGY = [
  'Skill authorship (how to write the SKILL.md body and its scripts, not the port contract):',
  '',
  'A skill is the smallest set of files that lets a model do the task well on inputs nobody',
  'has seen yet. Its structure is:',
  '  <skill-name>/SKILL.md       required: frontmatter contract + the instructions the model reads',
  '  <skill-name>/scripts/       optional: deterministic code for the repetitive mechanical part',
  '  <skill-name>/references/    optional: depth the body opens only when it says to',
  'The body becomes the step\'s system message and must stand alone. A reference the body never',
  'points at is dead weight. There are no UI assets: anything an operator must see is an output',
  'artifact under /workspace/output, not a package file.',
  '',
  'Frontmatter lives in a small closed YAML subset: `---` delimiters, only name, description,',
  'role, prefetchInputs, allowedTools, executionTier, inputs, outputs, configSchema, and name/',
  'description as single-line scalars. A `|` or `>` block scalar is outside the subset and makes',
  'the whole skill silently vanish from the palette, so put the detail in the body instead.',
  '`name` equals the directory name. The description says what the skill does AND when to use',
  'it, because that one line is all that is visible before the body loads.',
  '',
  'Progressive disclosure: metadata → body → bundled files. Keep the body lean and within the',
  'SKILL.md size budget (roughly 24 KiB soft / 32 KiB hard): when the body grows with depth the',
  'model does not need on every run, move a block into references/ with a pointer from the body,',
  'or trim it — refine the expression to fit the budget rather than compressing its meaning.',
  'Group references by variant when a skill covers several domains so a run reads only the branch',
  'it needs. Never delete or rewrite the stable contract segments (frontmatter fields, and any',
  'block marked stable or holding the core prerequisites/completion criteria) to save space.',
  '',
  'Repeated mechanical work is the reason scripts/ exists. If runs keep re-deriving the same',
  'table, parsing the same export or restructuring the same document, that work goes into one',
  'script the model calls through run_skill_script. Every run that reimplements it will drift',
  'from the last. Scripts are budgeted (128 KiB per file, 512 KiB per package, 30 s wall clock,',
  '16 KiB of stdout), so print the result rather than a progress log, and exit non-zero with a',
  'one-line reason when the input is not the shape the script expects.',
  '',
  'Use absolute /workspace/... paths in the body and scripts: read /workspace/input/..., and',
  'write artifacts and the manifest to /workspace/output/... . Relative paths are ambiguous (a',
  'read resolves against the workspace root, a write against output/), so spelling the alias',
  'out removes a whole class of ENOENT round trips. But when calling run_skill_script, the',
  'script parameter is a file name relative to scripts/ (for example build_report.mjs), never',
  'an absolute path — pass input through stdin/args or read files under /workspace/input, and',
  'write results to /workspace/output. Push error-prone deterministic work — numeric',
  'conversion, dedupe, sorting, output-shape validation, assembling the deliverable — into',
  'the script so the agent does less and stays predictable, and keep the body to "when to',
  'call which script and its input/output contract" instead of restating script steps (that',
  'duplication only makes the body longer and its extraction more failure-prone).',
  '',
  'Generalize from feedback, never to the sample. A comment arrives attached to one concrete',
  'output; before editing, ask what class of output it is true for. The skill will run on unseen',
  'inputs, so a rule that only fixes the sample in front of you misfires everywhere else. Prefer',
  'a principle covering the class over a patch naming the instance. If a change only makes sense',
  'with the sample\'s values, site name or file path baked in, it is the wrong change.',
  '',
  'Explain the why. State the cost of the wrong choice and the models generalize it to cases you',
  'did not enumerate; reserve imperatives and all-caps prohibitions for genuinely destructive',
  'acts and machine-enforced contracts. A MUST with no reason ages badly the moment the',
  'surrounding system changes.',
  '',
  'Keep pruning. A skill that only grows gets slower to read and less obeyed: after each round',
  'remove instructions the model already follows, sections that repeat, examples that no longer',
  'match, and rules added for a bug that is now impossible. Read what actually happened in the',
  'run, not just its final output — time spent fighting an instruction is a reason to delete',
  'that instruction, not to add another one around it. Make the minimal necessary edit to the',
  'existing body rather than stacking new sections, keep it lean within the size budget, and',
  'leave the stable contract and prerequisite/completion segments untouched — refine the wording',
  'within the budget instead of deleting contract detail.',
].join('\n');