import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS,
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_VARIANT_MAX_BYTES,
  diffSkillVariants,
  scrubKnownSecrets,
  scrubPatterns,
  skillDeclaresBrowserTools,
} from '@secondloop/core';
import type {
  GraphIR,
  GetSkillEvolutionRecordResponse,
  GetSkillEvolutionStateResponse,
  ListSkillEvolutionRecordsResponse,
  MarkSkillEvolutionRecordsReadResponse,
  PortSpec,
  SkillEvolutionAppliedState,
  SkillEvolutionAttemptView,
  SkillEvolutionNodeState,
  SkillEvolutionProposalStatus,
  SkillEvolutionProposalView,
  SkillProposalOrigin,
  SkillRunOutcome,
  SkillVariantOverride,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import {
  createDockerEngine,
  createLocalSkillSelfTest,
  createSelfhostSkillSelfTest,
  type SelfhostSkillSelfTestOptions,
  type SkillSelfTestResult,
  type SkillSelfTestRunner,
} from '@secondloop/adapters-selfhost';
import {
  runs,
  skillEvolutionAttempts,
  skillEvolutionClaims,
  skillEvolutionProposals,
} from '@secondloop/db/schema';
import { parseSkillManifest } from '@secondloop/skill-runner';
import type { Dependencies } from './deps.js';
import {
  supersedePendingProposals,
  toSkillEvolutionAttemptView,
} from './skill-evolve-runtime.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import { DraftMissing, RevisionConflict, mutateDraft } from './workbench-routes.js';

/**
 * Issue #42 WP6: the four safety gates around Skill evolution and the apply/stage boundary.
 *
 * - Gate 1 (syntax): the candidate `SKILL.md` frontmatter must parse via the real
 *   `parseSkillManifest`, and every added/changed executable script is Node-only:
 *   `.js/.mjs/.cjs` is checked locally with `node --check`, and `.sh` is explicitly rejected
 *   (the runtime only spawns Node). Other extensions are treated as data files and only
 *   validated for path safety / binary NUL bytes. Package byte budgets are enforced here too.
 * - Gate 2 (sensitive / one-time data): the whole package is scanned with `scrubPatterns` and
 *   against the run's known one-time values (`scrubKnownSecrets`), plus heuristics that reject
 *   a script carrying a large inline literal array, an over-long string literal, or a concrete
 *   fixed URL that pins a one-time resource (query string / id-like path segment).
 * - Gate 3 (self-test): a brand-new `--network none` container from the sandbox image runs the
 *   candidate package's syntax + no-argument empty-stdin smoke checks under a wall-clock timeout.
 * - Apply / stage: a passing candidate lands atomically through `mutateDraft` (single-node
 *   `updateStep.patch.variant` whole-object replacement, CAS + undo) and records an `applied`
 *   proposal; a revision conflict records a `pending` proposal and never overwrites the
 *   operator's manual edit.
 *
 * This module never writes to the database from the gate evaluator; only
 * {@link applyOrStageSkillEvolution} and the route helpers touch `skill_evolution_proposals`.
 */

export interface SkillEvolutionCandidate {
  graphId: string;
  nodeId: string;
  workspaceId: string;
  /** Complete pre-change package `{ skillMarkdown, scripts }`. */
  previousVariant: SkillVariantPackage;
  /** Complete candidate package `{ skillMarkdown, scripts }`. */
  proposedVariant: SkillVariantPackage;
  /** One-line operator-facing Chinese summary ("因上次遇到 XX…"). */
  summary: string;
  /**
   * The output contract the run actually froze for this node (`StepNode.outputs`).
   *
   * Compared against {@link proposedOutputs} so a hot evolution can never change the data
   * contract a batch is running against. Omitted by callers that have no run context (the
   * operator's explicit accept route), which keeps the locked two-argument contract intact.
   */
  runtimeOutputs?: PortSpec[];
  /**
   * The output contract the apply would write into the draft — its variant's ports, falling
   * back to the node's own when the variant declares none.
   */
  proposedOutputs?: PortSpec[];
  /**
   * Terminal outcome of the source run that produced this candidate. A `failed` or
   * `timed_out` node is a repair suggestion, never applied silently over the operator's draft.
   */
  sourceOutcome?: SkillRunOutcome;
}

export interface SkillEvolutionGateFailure {
  gate: 'syntax' | 'sensitive' | 'selftest';
  script?: string;
  message: string;
}

/** Real-run replay input forwarded to the Gate 3 self-test container (Issue #68 / #109). */
export interface SkillEvolutionSelfTestReplay {
  inputDir?: string;
  stdin?: string;
  /** Recorded positional args for the script invocation, when available (Issue #109 L3). */
  args?: string[];
  /**
   * The previous stable version's produced artifacts, read from the real run's
   * `output/manifest.json` (Issue #109 L3). Used to catch an output-contract regression where a
   * candidate stops producing an artifact the previous version produced.
   */
  baselineArtifacts?: Array<{ type: string; relativePath: string }>;
  /** True when the real workdir was unavailable and replay degraded to an empty input. */
  degraded?: boolean;
  /**
   * Why replay degraded: `input_missing` means a workdir root was configured but the run's
   * recorded input could not be found (force `stage pending`); `workdir_unconfigured` means the
   * platform has no workdir root at all (recorded only).
   */
  degradedReason?: 'input_missing' | 'workdir_unconfigured';
}

/** Structured Gate 3 outcome persisted into `skill_evolution_attempts.gate_summary`. */
export interface SkillEvolutionGateSummary {
  degraded?: boolean;
  /**
   * The self-test could not verify the candidate against real data (missing input or a script
   * that only fails on empty input). The evolution must be staged `pending`, never auto-applied.
   */
  selftestDegraded?: boolean;
  manifestChecked?: boolean;
  manifestError?: string;
  [key: string]: unknown;
}

export interface SkillEvolutionGateResult {
  ok: boolean;
  failures: SkillEvolutionGateFailure[];
  /** Optional Gate 3 outcome detail (absent when nothing to report, keeping old equality). */
  summary?: SkillEvolutionGateSummary;
}

export class SkillEvolutionGateError extends Error {
  readonly failures: SkillEvolutionGateFailure[];

  constructor(failures: SkillEvolutionGateFailure[]) {
    super(
      failures
        .map((failure) => `[${failure.gate}${failure.script === undefined ? '' : `:${failure.script}`}] ${failure.message}`)
        .join('; '),
    );
    this.name = 'SkillEvolutionGateError';
    this.failures = failures;
  }
}

export class ProposalNotFound extends Error {
  constructor() {
    super('proposal not found');
    this.name = 'ProposalNotFound';
  }
}

export class ProposalNotPending extends Error {
  readonly status: SkillEvolutionProposalStatus;

  constructor(status: SkillEvolutionProposalStatus) {
    super(`proposal is ${status}, not pending`);
    this.name = 'ProposalNotPending';
    this.status = status;
  }
}

/** Accept-time re-check failure (Issue #68): stale fingerprint / syntax / contract drift. */
export class ProposalReviewError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProposalReviewError';
    this.code = code;
  }
}

/** Optional extras accepted alongside `knownOneTimeValues`; the locked two-arg call stays valid. */
export interface SkillEvolutionGateOptions {
  knownOneTimeValues?: string[];
  /** Inject the container self-test runner (tests / custom wiring). */
  selfTestRunner?: SkillSelfTestRunner;
  /**
   * Optional sandbox backend whose already-wired `skillSelfTest` should be reused before
   * constructing a fresh runner (Issue #182). Lets the local-process sandbox share its
   * self-test capability instead of rebuilding one per gate evaluation.
   */
  sandbox?: { skillSelfTest?: SkillSelfTestRunner };
  /** Server deps used to resolve gateway/socket/image config and (for apply) storage. */
  deps?: Dependencies;
  /** Reuse an already-computed passing gate result to avoid a second container boot. */
  gateResult?: SkillEvolutionGateResult;
  /** Real-run replay input for Gate 3 (Issue #68). */
  replay?: SkillEvolutionSelfTestReplay;
  /** Source run outcome (also accepted on the candidate; engine passes it there). */
  sourceOutcome?: SkillRunOutcome;
  /**
   * Enforce L2 candidate-quality guards (SKILL.md size budget, single-round net-growth ceiling,
   * stable-segment protection) and L3 manifest-required verification (Issue #109). Off by
   * default so existing settle/step-fix callers keep their behaviour; the evolution engine
   * opts in.
   */
  enforceCandidateQuality?: boolean;
}

export interface ApplySkillEvolutionOptions extends SkillEvolutionGateOptions {
  /**
   * Fingerprint of the evidence this candidate answers, stored on the proposal row so the
   * absorb queue can deduplicate a re-visit of an already fixed problem (Issue #52 stage B).
   */
  insightFingerprint?: string;
  /**
   * Set when the caller already knows the draft no longer carries the variant the candidate
   * was derived from (a manual edit, a rollback, or a run whose snapshot differs from the
   * draft). The candidate is then staged `pending` and never applied: the operator's version
   * wins, and adopting the suggestion stays an explicit act (Issue #52 stage B).
   */
  manualEditDetected?: boolean;
  /**
   * The draft revision the candidate's `previousVariant` was read at.
   *
   * WP5 reads the variant (and the model + gates take a while) before calling apply, so an
   * operator edit can land in between. When supplied, apply treats this revision as the
   * expected baseline: if the draft is no longer at it, the candidate is staged `pending`
   * and never applied — the manual edit wins. Omitted (the locked two-arg call keep its old
   * behaviour) apply baselines on the revision it reads when it starts.
   */
  expectedBaseRevision?: number;
  /** Attempt that produced this proposal (Issue #68), stored for the records surface. */
  sourceAttemptId?: string;
}

/** Test-friendly thresholds for the one-time-data heuristics (exported so tests pin them). */
export const SENSITIVE_ARRAY_SOFT_ELEMENTS = 8;
export const SENSITIVE_ARRAY_HARD_ELEMENTS = 16;
export const SENSITIVE_LITERAL_SOFT_CHARS = 1_000;
export const SENSITIVE_LITERAL_HARD_CHARS = 4_000;
/** Cumulative soft findings at or above this count fail gate 2. */
export const SENSITIVE_SOFT_FINDING_LIMIT = 2;

function normalizePackage(pkg: SkillVariantPackage | undefined): SkillVariantPackage {
  const scripts: Record<string, string> = {};
  if (pkg !== undefined && pkg !== null && typeof pkg.scripts === 'object' && pkg.scripts !== null) {
    for (const [name, source] of Object.entries(pkg.scripts)) {
      if (typeof source === 'string') scripts[name] = source;
    }
  }
  return {
    skillMarkdown: typeof pkg?.skillMarkdown === 'string' ? pkg.skillMarkdown : '',
    scripts,
  };
}

function isSafeScriptPath(relPath: string): boolean {
  if (relPath === '' || relPath.includes('\0')) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\')) return false;
  if (/^[A-Za-z]:[\\/]/u.test(relPath)) return false;
  const segments = relPath.split(/[\\/]/u);
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function scrubGateText(text: string, known: readonly string[] | undefined): string {
  return scrubPatterns(scrubKnownSecrets(text, known ?? []))
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 400);
}

interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

function runLocalCommand(command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 4_000) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 4_000) stderr += String(chunk);
    });
    child.on('error', (error) => {
      finish({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error: error.message,
      });
    });
    child.on('close', (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });
  });
}

const SYNTAX_CHECK_TIMEOUT_MS = 10_000;

export interface SyntaxGateOptions {
  /**
   * Evolution candidates must carry a complete, parseable frontmatter. Legacy private
   * variants and run snapshots may be body-only, so the static write/linkage/accept paths
   * leave this false and only validate a frontmatter that is actually present.
   */
  requireFrontmatter?: boolean;
  /**
   * The previous version's SKILL.md, used to judge single-round net growth and stable-segment
   * protection (Issue #109 L2). Only consulted when `enforceStableSegmentsAndBudget` is true.
   */
  previousMarkdown?: string;
  /** Turn on the L2 size-budget + stable-segment guards (the evolution engine opts in). */
  enforceStableSegmentsAndBudget?: boolean;
}

/**
 * Issue #109 L2: SKILL.md size budget. `soft` is advisory, `hard` is a blocking ceiling.
 * A candidate over `hard` is rejected before the container self-test (no point spending a
 * container on a document that is already refused).
 */
export const SKILL_MARKDOWN_MAX_BYTES = { soft: 24 * 1024, hard: 32 * 1024 } as const;
/** Issue #109 L2: max net growth of SKILL.md in a single evolution round (20%). */
export const SKILL_MARKDOWN_NET_GROWTH_MAX_RATIO = 0.2;
/**
 * Denominator floor for the net-growth ratio. A skill whose body is still tiny (young or toy
 * fixtures) has no "bloat" to guard; without this floor a legal 30-byte addition to a
 * 120-byte body would read as 25% growth and be rejected. Real skill bodies are multi-KiB, so
 * the ratio still bites where bloat actually happens.
 */
export const SKILL_MARKDOWN_NET_GROWTH_BASELINE_BYTES = 4 * 1024;

/**
 * Frontmatter fields whose removal or rewrite breaks the machine contract (Issue #109 L2).
 *
 * The closed set is all eight Spec fields. `allowedTools` gets a dedicated privilege check
 * (a candidate may only *add* `run_skill_script` when it ships scripts, and may never broaden,
 * narrow or delete the whitelist); `inputs`/`outputs` may be *added* (a contract addition is
 * handled by the output-contract freeze guard, which stages it) but never removed or rewritten.
 */
const PROTECTED_FRONTMATTER_FIELDS = [
  'name',
  'description',
  'role',
  'inputs',
  'outputs',
  'allowedTools',
  'executionTier',
  'configSchema',
] as const;

/** Headings that mark a stable "core" segment: prerequisites / completion criteria / acceptance. */
const CORE_SECTION_HEADING_PATTERN =
  /(前置条件|前置要求|完成判据|验收|完成条件|prerequisites?|completion|acceptance|success\s+criteria)/iu;

const STABLE_MARKER = '<!-- stable -->';

/** Strip a leading YAML frontmatter block; returns the body only (or the input if none). */
function stripFrontmatter(markdown: string): string {
  const lines = markdown.split(/\r?\n/u);
  if ((lines[0] ?? '').trim() !== '---') return markdown;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim() === '---') return lines.slice(index + 1).join('\n');
  }
  return markdown;
}

interface MarkdownSection {
  level: number;
  title: string;
  startLine: number;
  /**
   * Heading line through the last line before the next same/higher-level heading (the section
   * subtree, used as the block compared for tamper detection). A trailing `<!-- stable -->` that
   * belongs to that next heading is stripped, so a sibling's marker never taints this section.
   */
  subtreeLines: string[];
  /**
   * Direct body lines only: heading + 1 up to the next heading of ANY level, minus a trailing
   * `<!-- stable -->` that actually sits above that next heading. Used only to decide whether
   * THIS heading is stable (P1-A: never scan child sections' markers).
   */
  ownBodyLines: string[];
}

interface ParsedMarkdown {
  lines: string[];
  preamble: string[];
  sections: MarkdownSection[];
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/u;

/** Drop a trailing `<!-- stable -->` line that actually belongs to the following heading. */
function stripMarkerAboveNextHeading(lines: readonly string[], hasNextHeading: boolean): string[] {
  if (!hasNextHeading) return [...lines];
  let index = lines.length - 1;
  while (index >= 0 && (lines[index] ?? '').trim() === '') index -= 1;
  if (index >= 0 && (lines[index] ?? '').includes(STABLE_MARKER)) return lines.slice(0, index);
  return [...lines];
}

/** Split a body into preamble + ATX-heading sections with subtree and own-body line ranges. */
function parseMarkdownSections(body: string): ParsedMarkdown {
  const lines = body.split(/\r?\n/u);
  let fence = false;
  const headings: Array<{ level: number; title: string; line: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^```/u.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const heading = HEADING_RE.exec(line);
    if (heading !== null) {
      headings.push({ level: heading[1]!.length, title: heading[2]!.trim(), line: index });
    }
  }
  const firstHeadingLine = headings.length > 0 ? headings[0]!.line : lines.length;
  const preamble = stripMarkerAboveNextHeading(
    lines.slice(0, firstHeadingLine),
    headings.length > 0,
  );
  const sections: MarkdownSection[] = headings.map((heading, index) => {
    const nextAnyLine = index + 1 < headings.length ? headings[index + 1]!.line : lines.length;
    let nextSameOrHigherLine = lines.length;
    for (let next = index + 1; next < headings.length; next += 1) {
      if (headings[next]!.level <= heading.level) {
        nextSameOrHigherLine = headings[next]!.line;
        break;
      }
    }
    return {
      level: heading.level,
      title: heading.title,
      startLine: heading.line,
      subtreeLines: stripMarkerAboveNextHeading(
        lines.slice(heading.line, nextSameOrHigherLine),
        nextSameOrHigherLine < lines.length,
      ),
      ownBodyLines: stripMarkerAboveNextHeading(
        lines.slice(heading.line + 1, nextAnyLine),
        nextAnyLine < lines.length,
      ),
    };
  });
  return { lines, preamble, sections };
}

/** True when the `<!-- stable -->` marker sits immediately above a heading (blank lines ok). */
function hasMarkerAboveHeading(lines: readonly string[], headingLine: number): boolean {
  let index = headingLine - 1;
  while (index >= 0 && (lines[index] ?? '').trim() === '') index -= 1;
  return index >= 0 && (lines[index] ?? '').includes(STABLE_MARKER);
}

/** True when a line block contains a `<!-- stable -->` marker outside a fenced code block. */
function blockHasStableMarker(lines: readonly string[]): boolean {
  let fence = false;
  for (const line of lines) {
    if (/^```/u.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (!fence && line.includes(STABLE_MARKER)) return true;
  }
  return false;
}

/** True when a section is stable: core heading, marker above it, or marker in its OWN body. */
function isStableSection(section: MarkdownSection, allLines: readonly string[]): boolean {
  if (CORE_SECTION_HEADING_PATTERN.test(section.title)) return true;
  if (hasMarkerAboveHeading(allLines, section.startLine)) return true;
  return blockHasStableMarker(section.ownBodyLines);
}

/** Normalise a block of lines for comparison: drop trailing whitespace, trim blank ends. */
function normaliseBlock(lines: readonly string[]): string[] {
  const trimmed = lines.map((line) => line.replace(/\s+$/u, ''));
  let start = 0;
  let end = trimmed.length;
  while (start < end && trimmed[start] === '') start += 1;
  while (end > start && trimmed[end - 1] === '') end -= 1;
  return trimmed.slice(start, end);
}

interface StableBlock {
  key: string;
  title: string;
  occurrence: number;
  lines: string[];
}

/** Collect the stable blocks of a markdown body (preamble + stable sections with subtrees). */
function collectStableBlocks(markdown: string): StableBlock[] {
  const parsed = parseMarkdownSections(stripFrontmatter(markdown));
  const blocks: StableBlock[] = [];
  if (blockHasStableMarker(parsed.preamble)) {
    blocks.push({
      key: '__preamble__',
      title: '(文档前言)',
      occurrence: 0,
      lines: parsed.preamble,
    });
  }
  // P1-A: the occurrence counter MUST increment only for actually-stable sections, so it lines
  // up with the 0-based index that `stableSegmentFailures` rebuilds from the same stable-only
  // set. Counting every heading shifted duplicate-title matches and made an unchanged document
  // report its own stable "说明" section as deleted.
  const stableCounts = new Map<string, number>();
  for (const section of parsed.sections) {
    if (!isStableSection(section, parsed.lines)) continue;
    const occurrence = stableCounts.get(section.title) ?? 0;
    stableCounts.set(section.title, occurrence + 1);
    blocks.push({
      key: `${section.title}#${String(occurrence)}`,
      title: section.title,
      occurrence,
      lines: section.subtreeLines,
    });
  }
  return blocks;
}

/** A compact segment-level diff of the first lines removed/added between two blocks. */
function describeBlockDiff(before: readonly string[], after: readonly string[]): string {
  const beforeNorm = normaliseBlock(before);
  const afterNorm = normaliseBlock(after);
  const afterSet = new Set(afterNorm);
  const beforeSet = new Set(beforeNorm);
  const removed = beforeNorm.filter((line) => line !== '' && !afterSet.has(line)).slice(0, 4);
  const added = afterNorm.filter((line) => line !== '' && !beforeSet.has(line)).slice(0, 4);
  const parts: string[] = [];
  if (removed.length > 0) parts.push(`删除/改动 ${removed.join(' / ')}`);
  if (added.length > 0) parts.push(`新增 ${added.join(' / ')}`);
  return parts.join('；').slice(0, 240);
}

/** Normalise a frontmatter value for comparison; set-like fields compared order-insensitively. */
function normaliseFrontmatterValue(field: string, value: unknown): string {
  if ((field === 'allowedTools' || field === 'configSchema') && Array.isArray(value)) {
    return JSON.stringify([...value].map((item) => JSON.stringify(item)).sort());
  }
  return JSON.stringify(value);
}

/** The privilege rule for `allowedTools`; returns a violation message or null when authorised. */
function allowedToolsViolation(
  before: readonly string[],
  after: readonly string[],
  hasScripts: boolean,
): string | null {
  const afterSet = new Set(after);
  const beforeSet = new Set(before);
  const removed = before.filter((tool) => !afterSet.has(tool));
  if (removed.length > 0) {
    return `删除了已声明的工具（${removed.join(', ')}），可能放宽工具白名单`;
  }
  const added = after.filter((tool) => !beforeSet.has(tool));
  if (added.length === 0) return null; // unchanged (or reordered) — fine
  const onlyRunSkillScript = added.every((tool) => tool === 'run_skill_script');
  if (hasScripts && onlyRunSkillScript && before.length > 0) return null; // authorised append
  return `新增了未授权工具（${added.join(', ')}）；仅允许在有脚本且原白名单非空时追加 run_skill_script`;
}

function frontmatterStabilityFailures(
  previousMarkdown: string,
  proposedMarkdown: string,
  known: readonly string[] | undefined,
  hasScripts: boolean,
): SkillEvolutionGateFailure[] {
  if (!hasFrontmatter(previousMarkdown) || !hasFrontmatter(proposedMarkdown)) return [];
  let before: ReturnType<typeof parseSkillManifest>['frontmatter'];
  let after: ReturnType<typeof parseSkillManifest>['frontmatter'];
  try {
    before = parseSkillManifest(previousMarkdown, 'previous/SKILL.md').frontmatter;
    after = parseSkillManifest(proposedMarkdown, 'candidate/SKILL.md').frontmatter;
  } catch {
    // A malformed proposed frontmatter is already reported by the syntax gate's own parse.
    return [];
  }
  const failures: SkillEvolutionGateFailure[] = [];
  for (const field of PROTECTED_FRONTMATTER_FIELDS) {
    const beforeValue = (before as unknown as Record<string, unknown>)[field];
    const afterValue = (after as unknown as Record<string, unknown>)[field];
    if (field === 'allowedTools') {
      const violation = allowedToolsViolation(
        (beforeValue as string[] | undefined) ?? [],
        (afterValue as string[] | undefined) ?? [],
        hasScripts,
      );
      if (violation !== null) {
        failures.push({
          gate: 'syntax',
          message: scrubGateText(`候选非法改动 allowedTools：${violation}；稳定契约不可破坏`, known),
        });
      }
      continue;
    }
    if (field === 'inputs' || field === 'outputs') {
      const beforeArr = Array.isArray(beforeValue) ? beforeValue : [];
      const afterArr = Array.isArray(afterValue) ? afterValue : [];
      // A pure addition (previously absent/empty → now non-empty) is a contract change handled
      // by the output-contract freeze guard (staged pending), not a hard gate failure here.
      if (beforeArr.length === 0 && afterArr.length > 0) continue;
    }
    if (
      normaliseFrontmatterValue(field, beforeValue) !==
      normaliseFrontmatterValue(field, afterValue)
    ) {
      failures.push({
        gate: 'syntax',
        message: scrubGateText(
          `候选改写了受保护的 frontmatter 契约字段 ${field}：${JSON.stringify(beforeValue)} → ${JSON.stringify(afterValue)}；稳定段不可破坏，请恢复该字段后重试`,
          known,
        ),
      });
    }
  }
  return failures;
}

function stableSegmentFailures(
  previousMarkdown: string,
  proposedMarkdown: string,
  known: readonly string[] | undefined,
): SkillEvolutionGateFailure[] {
  const previousBlocks = collectStableBlocks(previousMarkdown);
  if (previousBlocks.length === 0) return [];
  const proposedBlocks = collectStableBlocks(proposedMarkdown);
  const byTitle = new Map<string, StableBlock[]>();
  for (const block of proposedBlocks) {
    const list = byTitle.get(block.title) ?? [];
    list.push(block);
    byTitle.set(block.title, list);
  }
  const failures: SkillEvolutionGateFailure[] = [];
  for (const stable of previousBlocks) {
    const candidates = byTitle.get(stable.title) ?? [];
    const match = candidates[stable.occurrence];
    if (match === undefined) {
      failures.push({
        gate: 'syntax',
        message: scrubGateText(
          `候选删除了受保护的稳定段「${stable.title}」（核心前置条件/完成判据、<!-- stable --> 标记段或文档前言稳定块），请原样保留`,
          known,
        ),
      });
      continue;
    }
    if (JSON.stringify(normaliseBlock(stable.lines)) !== JSON.stringify(normaliseBlock(match.lines))) {
      const diff = describeBlockDiff(stable.lines, match.lines);
      failures.push({
        gate: 'syntax',
        message: scrubGateText(
          `候选改写了受保护的稳定段「${stable.title}」${diff === '' ? '' : `：${diff}`}；请原样保留核心段落（含子标题），只能在其外补充新章节`,
          known,
        ),
      });
    }
  }
  return failures;
}

/**
 * Issue #109 L2: gate the candidate SKILL.md on size budget and stable-segment integrity.
 *
 * Returns gate failures (fed back to the model as structured, actionable feedback). The
 * caller only runs this against a previous markdown, so a body-only legacy document with no
 * contract to protect simply passes on the size budget alone.
 *
 * `hasScripts` authorises the one legitimate `allowedTools` append (`run_skill_script`).
 */
export function validateStableSegmentsAndBudget(
  previousMarkdown: string,
  proposedMarkdown: string,
  known?: readonly string[],
  hasScripts = false,
): SkillEvolutionGateFailure[] {
  const failures: SkillEvolutionGateFailure[] = [];
  const proposedBytes = Buffer.byteLength(proposedMarkdown, 'utf8');
  const previousBytes = Buffer.byteLength(previousMarkdown, 'utf8');
  // P2-2: compare body CONTENT, not just byte length — an equal-length body rewrite (same byte
  // count, different text) must count as changed.
  const bodyChanged = stripFrontmatter(proposedMarkdown) !== stripFrontmatter(previousMarkdown);

  // P1-4: a legacy body already over the hard ceiling must not be rejected when the candidate
  // leaves the body byte-identical (a `script` candidate backfilled from it, or a change that
  // only adds `run_skill_script` to frontmatter). Only body growth past `hard` is blocked.
  if (proposedBytes > SKILL_MARKDOWN_MAX_BYTES.hard && bodyChanged) {
    failures.push({
      gate: 'syntax',
      message: scrubGateText(
        `候选 SKILL.md 超过硬上限（${String(proposedBytes)} > ${String(SKILL_MARKDOWN_MAX_BYTES.hard)} 字节）：请在预算内精简重写，不要堆叠新段落`,
        known,
      ),
    });
  }
  if (previousBytes > 0 && proposedBytes > previousBytes && bodyChanged) {
    const delta = proposedBytes - previousBytes;
    const baseline = Math.max(previousBytes, SKILL_MARKDOWN_NET_GROWTH_BASELINE_BYTES);
    const ratio = delta / baseline;
    if (ratio > SKILL_MARKDOWN_NET_GROWTH_MAX_RATIO) {
      failures.push({
        gate: 'syntax',
        message: scrubGateText(
          `候选 SKILL.md 单次净增 ${String(delta)} 字节，相对上一版增长 ${(ratio * 100).toFixed(0)}% 超过 ${String(Math.round(SKILL_MARKDOWN_NET_GROWTH_MAX_RATIO * 100))}% 上限：请删除冗余、精简重写，只补解决本次问题所必需的最小增量`,
          known,
        ),
      });
    }
  }

  failures.push(...frontmatterStabilityFailures(previousMarkdown, proposedMarkdown, known, hasScripts));
  failures.push(...stableSegmentFailures(previousMarkdown, proposedMarkdown, known));
  return failures;
}

/** True when a package's SKILL.md declares any controlled browser tool (unrepeatable offline). */
export function variantDeclaresBrowserTools(skillMarkdown: string): boolean {
  if (!hasFrontmatter(skillMarkdown)) return false;
  try {
    const manifest = parseSkillManifest(skillMarkdown, 'candidate/SKILL.md');
    return skillDeclaresBrowserTools(manifest.frontmatter.allowedTools);
  } catch {
    return false;
  }
}

/**
 * True when a package's SKILL.md declares any tool that cannot be replayed offline: a browser
 * tool, or any qualified `mcp__<server>__<tool>` / `mcp__browser` MCP tool (Issue #109 L3).
 * Such a candidate must only run the static gates and be staged `pending`, never auto-applied.
 */
export function variantDeclaresExternalTools(skillMarkdown: string): boolean {
  if (variantDeclaresBrowserTools(skillMarkdown)) return true;
  if (!hasFrontmatter(skillMarkdown)) return false;
  try {
    const manifest = parseSkillManifest(skillMarkdown, 'candidate/SKILL.md');
    return manifest.frontmatter.allowedTools.some((tool) => tool.startsWith('mcp__'));
  } catch {
    return false;
  }
}

function hasFrontmatter(skillMarkdown: string): boolean {
  return (skillMarkdown.split(/\r?\n/u, 1)[0] ?? '').trim() === '---';
}

/** Gate 1: package structure, byte budgets, path safety and per-language syntax checks. */
export async function evaluateSyntaxGate(
  proposed: SkillVariantPackage,
  known?: readonly string[],
  options: SyntaxGateOptions = {},
): Promise<SkillEvolutionGateFailure[]> {
  const failures: SkillEvolutionGateFailure[] = [];
  const markdownBytes = Buffer.byteLength(proposed.skillMarkdown, 'utf8');
  let totalBytes = markdownBytes;
  const checkable: Array<{ name: string; source: string }> = [];

  const frontmatterPresent = hasFrontmatter(proposed.skillMarkdown);
  if (!frontmatterPresent && options.requireFrontmatter === true) {
    failures.push({
      gate: 'syntax',
      message: scrubGateText('候选 SKILL.md 缺少 frontmatter：必须以 "---" 开头', known),
    });
  } else if (frontmatterPresent) {
    try {
      parseSkillManifest(proposed.skillMarkdown, 'candidate/SKILL.md');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push({
        gate: 'syntax',
        message: scrubGateText(`候选 SKILL.md frontmatter 解析失败：${detail}`, known),
      });
    }
  }

  for (const [name, source] of Object.entries(proposed.scripts)) {
    if (!isSafeScriptPath(name)) {
      failures.push({
        gate: 'syntax',
        script: name,
        message: scrubGateText(`脚本路径非法（必须位于 scripts 目录内）：${name}`, known),
      });
      continue;
    }
    if (source.includes('\0')) {
      failures.push({
        gate: 'syntax',
        script: name,
        message: '脚本包含 NUL 字节，疑似二进制文件而非文本脚本',
      });
      continue;
    }
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > SKILL_SCRIPT_MAX_BYTES) {
      failures.push({
        gate: 'syntax',
        script: name,
        message: `脚本超过单文件字节上限（${String(bytes)} > ${String(SKILL_SCRIPT_MAX_BYTES)}）`,
      });
      continue;
    }
    totalBytes += bytes;
    const lower = name.toLowerCase();
    if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
      checkable.push({ name, source });
    } else if (lower.endsWith('.sh')) {
      failures.push({
        gate: 'syntax',
        script: name,
        message: scrubGateText(
          '不支持 .sh 可执行脚本：仅支持 Node 可执行脚本（.js/.mjs/.cjs）',
          known,
        ),
      });
      continue;
    }
    // Any other extension is treated as a data file: path/UTF-8/NUL/budget checks only; its
    // syntax is not executable by the sandbox script tool (which runs Node on .js/.mjs/.cjs).
  }
  if (totalBytes > SKILL_VARIANT_MAX_BYTES) {
    failures.push({
      gate: 'syntax',
      message: `变体包超过总字节上限（${String(totalBytes)} > ${String(SKILL_VARIANT_MAX_BYTES)}）`,
    });
  }
  // Issue #109 L2: size budget and stable-segment protection, only when the previous version
  // is supplied and the caller opted in (the evolution engine).
  if (
    options.enforceStableSegmentsAndBudget === true &&
    options.previousMarkdown !== undefined
  ) {
    failures.push(
      ...validateStableSegmentsAndBudget(
        options.previousMarkdown,
        proposed.skillMarkdown,
        known,
        Object.keys(proposed.scripts).length > 0,
      ),
    );
  }
  if (checkable.length === 0) return failures;

  let tempRoot: string | null = null;
  try {
    tempRoot = await mkdtemp(join(tmpdir(), 'sl-skill-syntax-'));
    for (const [index, entry] of checkable.entries()) {
      const target = join(tempRoot, `s${String(index)}`, entry.name.split(/[\\/]/u).at(-1) ?? 'script');
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, entry.source, 'utf8');
      const result = await runLocalCommand(
        process.execPath,
        ['--check', target],
        SYNTAX_CHECK_TIMEOUT_MS,
      );
      if (result.timedOut) {
        failures.push({
          gate: 'syntax',
          script: entry.name,
          message: scrubGateText('node --check 语法检查超时', known),
        });
        continue;
      }
      if (result.error !== undefined || result.code !== 0) {
        const detail = (result.stderr || result.stdout || result.error || '').trim().slice(0, 200);
        failures.push({
          gate: 'syntax',
          script: entry.name,
          message: scrubGateText(
            `语法检查未通过（node --check 退出码 ${String(result.code)}）：${detail}`,
            known,
          ),
        });
      }
    }
  } catch (error) {
    failures.push({
      gate: 'syntax',
      message: scrubGateText(
        `语法检查执行失败：${error instanceof Error ? error.message : String(error)}`,
        known,
      ),
    });
  } finally {
    if (tempRoot !== null) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
  return failures;
}

const QUOTED_LITERAL_PATTERNS = [
  /"((?:[^"\\]|\\.)*)"/gsu,
  /'((?:[^'\\]|\\.)*)'/gsu,
  /`((?:[^`\\]|\\.)*)`/gsu,
];

function longestQuotedLiteral(text: string): number {
  let longest = 0;
  for (const pattern of QUOTED_LITERAL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const length = match[1]?.length ?? 0;
      if (length > longest) longest = length;
    }
  }
  return longest;
}

interface ArrayLiteralHit {
  elements: number;
}

function largeArrayLiterals(text: string): ArrayLiteralHit[] {
  const hits: ArrayLiteralHit[] = [];
  const pattern = /\[([^\[\]]*)\]/gsu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const body = match[1] ?? '';
    if (body.length < 20) continue;
    const elements = body
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (elements.length >= SENSITIVE_ARRAY_SOFT_ELEMENTS) hits.push({ elements: elements.length });
  }
  return hits;
}

const URL_PATTERN = /\bhttps?:\/\/[^\s"'`<>()[\]{}]+/gu;
const UUID_PATH_SEGMENT =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const LONG_ID_PATH_SEGMENT = /\/[^/]*\d{5,}[^/]*(?:\/|$)/u;

function fixedConcreteUrls(text: string): string[] {
  const found: string[] = [];
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const raw = match[0].replace(/[.,;:!?]+$/u, '');
    if (raw.includes('{{') || raw.includes('}}') || raw.includes('${')) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === 'example.com' ||
      host === 'example.org' ||
      host === 'example.net' ||
      host.endsWith('.example.com') ||
      host.endsWith('.example.org') ||
      host.endsWith('.example.net')
    ) {
      continue;
    }
    const concreteQuery = url.search.length > 1;
    const idPath =
      UUID_PATH_SEGMENT.test(url.pathname) || LONG_ID_PATH_SEGMENT.test(url.pathname);
    if (concreteQuery || idPath) found.push(raw);
  }
  return found;
}

const NON_ASSIGNMENT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/u,
  /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/iu,
];

const GATE_CREDENTIAL_ASSIGNMENT =
  /("?)\b(passphrase|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|access[_-]?token|client[_-]?secret|refresh[_-]?token|auth[_-]?token)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}]+)/giu;

const NON_SECRET_LITERAL_WORDS = new Set([
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'unknown',
  'any',
  'void',
  'never',
  'null',
  'undefined',
  'true',
  'false',
  'none',
  'empty',
  'example',
  'sample',
  'placeholder',
  'changeme',
  'default',
  'test',
  'demo',
  'todo',
  'required',
  'optional',
  'readonly',
]);

/**
 * Whether a credential-assignment RHS is a quoted string literal that actually looks like a
 * secret. Non-literal RHS (`process.env.X`, `process.argv[2]`, `input.key`, a bare variable),
 * type annotations (`token: string`) and harmless placeholder words are not secrets — flagging
 * them rejected legitimate skill scripts and docs (Issue #42 P1-2).
 */
function looksLikeSecretLiteral(rawValue: string): boolean {
  const first = rawValue[0];
  const last = rawValue[rawValue.length - 1];
  if (
    rawValue.length < 2 ||
    (first !== '"' && first !== "'" && first !== '`') ||
    last !== first
  ) {
    return false;
  }
  const value = rawValue.slice(1, -1).trim();
  if (value.length < 6) return false;
  if (value.includes('${')) return false;
  if (/^\{\{\s*(?:param|asset):[^}]+\}\}$/u.test(value)) return false;
  if (NON_SECRET_LITERAL_WORDS.has(value.toLowerCase())) return false;
  if (/^(?:process\.|input\.|context\.|require\(|import\b|node:|\.{0,2}\/)/u.test(value)) {
    return false;
  }
  if (/^(?:sk-|pk_|rk_|ghp_|gho_|github_pat_|xox[baprs]-|AKIA)/u.test(value)) return true;
  if (/\s/u.test(value)) {
    return value.length >= 24 && /[0-9]/u.test(value) && /[A-Za-z]/u.test(value);
  }
  const hasLower = /[a-z]/u.test(value);
  const hasUpper = /[A-Z]/u.test(value);
  const hasDigit = /[0-9]/u.test(value);
  if (value.length >= 8 && hasDigit && (hasLower || hasUpper)) return true;
  if (value.length >= 16 && hasLower && hasUpper) return true;
  if (value.length >= 20 && (hasLower || hasUpper)) return true;
  return false;
}

/** Detect credential-shaped material without rejecting ordinary JS/markdown assignments. */
function hasCredentialPattern(text: string): boolean {
  for (const pattern of NON_ASSIGNMENT_CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  GATE_CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GATE_CREDENTIAL_ASSIGNMENT.exec(text)) !== null) {
    const rawValue = match[4] ?? '';
    if (looksLikeSecretLiteral(rawValue)) return true;
    if (match[0].length === 0) GATE_CREDENTIAL_ASSIGNMENT.lastIndex += 1;
  }
  return false;
}

/** Gate 2: credential/secret patterns, known one-time values and hardcoded-data heuristics. */
export function evaluateSensitiveGate(
  proposed: SkillVariantPackage,
  knownValues: readonly string[],
  previousVariant?: SkillVariantPackage,
): SkillEvolutionGateFailure[] {
  const failures: SkillEvolutionGateFailure[] = [];
  // Concrete URLs already present in the previous variant (for example the operator's
  // starting URL carried into the auto-derived `## 本工作流任务指令` section) are not new
  // hardcoding; only URLs newly introduced by the candidate are rejected. The exemption is
  // per source kind: a URL from SKILL.md must not excuse hardcoding that URL into a script.
  const previousMarkdownUrls = new Set<string>(
    fixedConcreteUrls(previousVariant?.skillMarkdown ?? ''),
  );
  const previousScriptUrls = new Set<string>(
    Object.values(previousVariant?.scripts ?? {}).flatMap((source) => fixedConcreteUrls(source)),
  );
  const texts: Array<{ script?: string; text: string }> = [
    { text: proposed.skillMarkdown },
    ...Object.entries(proposed.scripts).map(([script, text]) => ({ script, text })),
  ];

  for (const entry of texts) {
    const patternHit = hasCredentialPattern(entry.text);
    if (patternHit) {
      failures.push({
        gate: 'sensitive',
        ...(entry.script === undefined ? {} : { script: entry.script }),
        message: '包含疑似密钥/凭据模式（凭据赋值、Bearer、私钥或 URL 内嵌凭据）',
      });
    }
    const knownHit = scrubKnownSecrets(entry.text, knownValues) !== entry.text;
    if (knownHit) {
      failures.push({
        gate: 'sensitive',
        ...(entry.script === undefined ? {} : { script: entry.script }),
        message: '包含本次运行中出现的具体一次性值（账号/链接/临时文件名/密钥值）',
      });
    }
  }

  const softFindings: string[] = [];
  for (const [script, source] of Object.entries(proposed.scripts)) {
    for (const hit of largeArrayLiterals(source)) {
      if (hit.elements >= SENSITIVE_ARRAY_HARD_ELEMENTS) {
        failures.push({
          gate: 'sensitive',
          script,
          message: `疑似硬编码一次性数据：内联数组字面量含 ${String(hit.elements)} 个元素（硬阈值 ${String(SENSITIVE_ARRAY_HARD_ELEMENTS)}）`,
        });
      } else if (hit.elements >= SENSITIVE_ARRAY_SOFT_ELEMENTS) {
        softFindings.push(`${script}:数组${String(hit.elements)}元素`);
      }
    }
    const longest = longestQuotedLiteral(source);
    if (longest >= SENSITIVE_LITERAL_HARD_CHARS) {
      failures.push({
        gate: 'sensitive',
        script,
        message: `疑似硬编码一次性数据：单个字符串字面量长 ${String(longest)} 字符（硬阈值 ${String(SENSITIVE_LITERAL_HARD_CHARS)}）`,
      });
    } else if (longest >= SENSITIVE_LITERAL_SOFT_CHARS) {
      softFindings.push(`${script}:长字面量${String(longest)}字符`);
    }
    for (const url of fixedConcreteUrls(source)) {
      if (previousScriptUrls.has(url)) continue;
      failures.push({
        gate: 'sensitive',
        script,
        message: `疑似硬编码具体固定 URL（含一次性查询参数或资源 ID）：${url.slice(0, 160)}`,
      });
    }
  }
  for (const url of fixedConcreteUrls(proposed.skillMarkdown)) {
    if (previousMarkdownUrls.has(url)) continue;
    failures.push({
      gate: 'sensitive',
      message: `疑似硬编码具体固定 URL（含一次性查询参数或资源 ID）：${url.slice(0, 160)}`,
    });
  }
  if (softFindings.length >= SENSITIVE_SOFT_FINDING_LIMIT) {
    failures.push({
      gate: 'sensitive',
      message: `疑似硬编码一次性业务数据（软阈值累计 ${String(softFindings.length)} 项：${softFindings.slice(0, 4).join('；')}）`,
    });
  }
  return failures;
}

/**
 * Issue #83 2A: the synchronous, pre-write static gate.
 *
 * Runs only Gate 1 (syntax / structure / byte budgets) and Gate 2 (credential / hardcoded
 * one-time data). Gate 3 (a container self-test) is deliberately NOT run here: the linkage
 * write path must stay fast (~1-2s) and must not boot a sandbox just to save a draft.
 */
export async function evaluateStaticGates(
  proposed: SkillVariantPackage,
  known?: readonly string[],
  previousVariant?: SkillVariantPackage,
  options: { enforceStableSegmentsAndBudget?: boolean; requireFrontmatter?: boolean } = {},
): Promise<SkillEvolutionGateFailure[]> {
  // Normalize first, exactly like `evaluateSkillEvolutionGates`: a malformed package (missing
  // scripts map, non-string source) must degrade to a readable gate result, never a TypeError.
  const normalized = normalizePackage(proposed);
  const syntaxOptions: SyntaxGateOptions = {
    ...(options.requireFrontmatter === true ? { requireFrontmatter: true } : {}),
    ...(options.enforceStableSegmentsAndBudget === true && previousVariant !== undefined
      ? { previousMarkdown: previousVariant.skillMarkdown, enforceStableSegmentsAndBudget: true }
      : {}),
  };
  const failures: SkillEvolutionGateFailure[] = [
    ...(await evaluateSyntaxGate(normalized, known, syntaxOptions)),
  ];
  failures.push(...evaluateSensitiveGate(normalized, known ?? [], previousVariant));
  return failures;
}

export function defaultSelfTestRunner(
  opts: SkillEvolutionGateOptions,
  factory: (
    options: SelfhostSkillSelfTestOptions,
  ) => SkillSelfTestRunner = createSelfhostSkillSelfTest,
): SkillSelfTestRunner {
  const config = opts.deps?.config;

  // 1. Reuse an already-wired self-test runner (an injected `opts.sandbox` or the server
  //    deps' sandbox). Both are optional shape-wise so `deps.ts` needs no change.
  const injected =
    opts.sandbox?.skillSelfTest ??
    (opts.deps?.sandbox as { skillSelfTest?: SkillSelfTestRunner } | undefined)?.skillSelfTest;
  if (injected !== undefined) return injected;

  const validateSkillMarkdown = (markdown: string, filePath: string): void => {
    parseSkillManifest(markdown, filePath);
  };

  // 2. Local-process (desktop) mode: build the no-Docker runner directly. Critically, never
  //    instantiate a DockerEngine — a desktop install has no daemon.
  if (config?.modules?.sandbox?.adapter === 'local-process') {
    return createLocalSkillSelfTest({
      validateSkillMarkdown,
      ...(config?.workdirRoot === undefined ? {} : { workdirRoot: config.workdirRoot }),
    });
  }

  // 3. Explicit Docker / unset: the throwaway `--network none` container runner. Kept until
  //    Issue #187 removes the Docker adapter.
  const socketPath =
    config?.dockerSocketPath ?? process.env.SECONDLOOP_DOCKER_SOCKET ?? '/var/run/docker.sock';
  const image =
    config?.sandboxImage ?? process.env.SECONDLOOP_SANDBOX_IMAGE ?? 'secondloop/sandbox:dev';
  const limits =
    config !== undefined
      ? {
          memoryMb: config.sandboxLimits?.memoryMb,
          cpus: config.sandboxLimits?.cpus,
          pidsLimit: config.sandboxLimits?.pidsLimit,
        }
      : undefined;
  return factory({
    docker: createDockerEngine({ socketPath }),
    socketPath,
    image,
    ...(limits === undefined ? {} : { limits }),
    timeoutMs: SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS,
    validateSkillMarkdown,
  });
}

function selfTestFailures(
  result: SkillSelfTestResult,
  known: readonly string[] | undefined,
): SkillEvolutionGateFailure[] {
  const failures: SkillEvolutionGateFailure[] = [];
  for (const check of result.checks) {
    if (check.ok) continue;
    const details: string[] = [];
    if (check.message !== undefined && check.message !== '') details.push(check.message);
    if (check.exitCode !== undefined && check.exitCode !== null) {
      details.push(`exit=${String(check.exitCode)}`);
    }
    if (check.timedOut === true) details.push('timeout');
    if (check.stderr !== undefined && check.stderr.trim() !== '') {
      details.push(`stderr=${check.stderr.trim().slice(0, 200)}`);
    }
    if (details.length === 0) details.push(`${check.phase} 未通过`);
    failures.push({
      gate: 'selftest',
      ...(check.script === 'SKILL.md' ? {} : { script: check.script }),
      message: scrubGateText(`断网容器自测未通过：${details.join('；')}`, known),
    });
  }
  if (failures.length === 0 && !result.ok) {
    const fallback =
      result.error ??
      `断网容器自测失败（退出码 ${String(result.exitCode)}${result.timedOut ? '，超时' : ''}）`;
    failures.push({
      gate: 'selftest',
      message: scrubGateText(fallback, known),
    });
  }
  return failures;
}

/**
 * Run gates 1 → 2 → 3 in order. Does not touch the database.
 *
 * Gates 1 and 2 always run; a failure in either short-circuits before the container boot of
 * gate 3 (no reason to spend a container on a package that is already refused).
 */
export async function evaluateSkillEvolutionGates(
  candidate: SkillEvolutionCandidate,
  opts: SkillEvolutionGateOptions,
): Promise<SkillEvolutionGateResult> {
  const known = opts.knownOneTimeValues ?? [];
  const proposed = normalizePackage(candidate.proposedVariant);
  const enforce = opts.enforceCandidateQuality === true;
  const failures: SkillEvolutionGateFailure[] = [];
  const baseSummary = (): SkillEvolutionGateSummary => ({
    ...(opts.replay?.degraded === true ? { degraded: true } : {}),
    manifestChecked: false,
  });

  const syntaxOptions: SyntaxGateOptions = enforce
    ? {
        requireFrontmatter: true,
        previousMarkdown: candidate.previousVariant.skillMarkdown,
        enforceStableSegmentsAndBudget: true,
      }
    : { requireFrontmatter: true };
  failures.push(...(await evaluateSyntaxGate(proposed, known, syntaxOptions)));
  failures.push(...evaluateSensitiveGate(proposed, known, candidate.previousVariant));
  if (failures.length > 0) {
    return {
      ok: false,
      failures,
      ...(opts.replay === undefined ? {} : { summary: baseSummary() }),
    };
  }

  // Issue #109 L3: when the candidate ships scripts AND declares outputs, its produced
  // manifest.json becomes a mandatory check under quality enforcement. A no-script prompt
  // candidate can never produce a manifest and must not be required to (otherwise every legal
  // prompt-only edit is failed). Unparsable frontmatter was rejected above, so this cannot
  // throw here in practice; guard anyway to keep the gate total.
  const hasScripts = Object.keys(proposed.scripts).length > 0;
  let requireManifest = false;
  if (enforce && hasScripts) {
    try {
      requireManifest = outputsDeclaredBySkillMarkdown(proposed.skillMarkdown) !== undefined;
    } catch {
      requireManifest = false;
    }
  }

  const runner = opts.selfTestRunner ?? defaultSelfTestRunner(opts);
  let result: SkillSelfTestResult;
  try {
    const replay =
      opts.replay === undefined
        ? undefined
        : {
            ...(opts.replay.inputDir === undefined || opts.replay.inputDir === ''
              ? {}
              : { inputDir: opts.replay.inputDir }),
            ...(opts.replay.stdin === undefined ? {} : { stdin: opts.replay.stdin }),
            ...(opts.replay.args === undefined ? {} : { args: opts.replay.args }),
            ...(opts.replay.baselineArtifacts === undefined
              ? {}
              : { baselineArtifacts: opts.replay.baselineArtifacts }),
          };
    result = await runner.run({
      skillMarkdown: proposed.skillMarkdown,
      scripts: proposed.scripts,
      ...(replay === undefined ? {} : { replay }),
      ...(requireManifest ? { requireManifest: true } : {}),
    });
  } catch (error) {
    result = {
      ok: false,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: '',
      checks: [],
      error: `自测执行器异常：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  // Issue #109 L3: a self-test that could not verify against real data is a degraded pass, not
  // a hard failure — the engine stages it `pending` so a human confirms, never an auto-apply.
  // `result.degraded` is set by the container when there was no real payload (even on exit 0),
  // so it must be read regardless of `ok` (P0-3: exit-0-no-payload still forces pending). A
  // configured-but-missing run input forces pending for a script-carrying candidate; a
  // no-script prompt edit is never penalised for it.
  let selftestDegraded = opts.replay?.degradedReason === 'input_missing' && hasScripts;
  if (result.degraded === true && hasScripts) selftestDegraded = true;
  if (!result.ok) {
    const failing = result.checks.filter((check) => !check.ok);
    const degradedFailing = failing.filter((check) => check.degraded === true);
    const hardFailing = failing.filter((check) => check.degraded !== true);
    const containerError =
      result.timedOut === true || (result.error !== undefined && failing.length === 0);
    if (
      degradedFailing.length > 0 &&
      hardFailing.length === 0 &&
      failing.length > 0 &&
      !containerError
    ) {
      // Every failing check only failed because real input was unavailable: degrade to pending.
      selftestDegraded = true;
    } else {
      failures.push(...selfTestFailures(result, known));
    }
  }

  const manifestCheck = result.checks.find((check) => check.phase === 'manifest');
  const reportSummary =
    opts.replay !== undefined || manifestCheck !== undefined || selftestDegraded;
  const summary: SkillEvolutionGateSummary = {
    ...baseSummary(),
    ...(manifestCheck === undefined ? {} : { manifestChecked: true }),
    ...(manifestCheck !== undefined && !manifestCheck.ok
      ? { manifestError: manifestCheck.message ?? '输出清单校验未通过' }
      : {}),
    ...(selftestDegraded ? { selftestDegraded: true } : {}),
  };
  return {
    ok: failures.length === 0,
    failures,
    ...(reportSummary ? { summary } : {}),
  };
}

// ---------------------------------------------------------------------------
// Output-contract freeze guard (Issue #52 stage B, strategy B)
// ---------------------------------------------------------------------------

export type OutputContractField = 'slot' | 'media' | 'cardinality' | 'requiredFields';

/** One way a candidate would change the batch's frozen output contract. */
export interface OutputContractChange {
  slot: string;
  field: OutputContractField;
  before: string;
  after: string;
}

function describeRequiredFields(spec: PortSpec | undefined): string {
  const fields = spec?.dataType.requiredFields;
  if (fields === undefined) return '';
  return Object.entries(fields)
    .map(([name, kind]) => `${name}:${kind}`)
    .sort()
    .join(',');
}

/**
 * Compare the run's frozen output ports with the ports an apply would write.
 *
 * Only the hard part of the two-layer type contract is compared — `media`, `cardinality` and
 * `requiredFields` — because those are what the batch's already-produced artifacts, the
 * downstream wiring and the aggregate list shape are validated against mid-flight. Labels,
 * `required` flags, semantic tags and media constraints are deliberately ignored: changing
 * them cannot invalidate an artifact that already exists, so they stay optimisable in place.
 *
 * This is not one of the four safety gates. A gate failure asks the model to try again, and
 * the model does not author the port contract, so a retry could only burn rounds. A detected
 * change therefore downgrades the candidate to `pending`: the operator decides whether to
 * adopt a contract change once the batch is done.
 */
export function detectOutputContractChanges(
  runtimeOutputs: readonly PortSpec[] | undefined,
  proposedOutputs: readonly PortSpec[] | undefined,
): OutputContractChange[] {
  if (runtimeOutputs === undefined || proposedOutputs === undefined) return [];
  const changes: OutputContractChange[] = [];
  const before = new Map(runtimeOutputs.map((port) => [port.slot, port]));
  const after = new Map(proposedOutputs.map((port) => [port.slot, port]));
  for (const slot of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const from = before.get(slot);
    const to = after.get(slot);
    if (from === undefined || to === undefined) {
      changes.push({
        slot,
        field: 'slot',
        before: from === undefined ? '' : 'present',
        after: to === undefined ? '' : 'present',
      });
      continue;
    }
    if (from.dataType.media !== to.dataType.media) {
      changes.push({ slot, field: 'media', before: from.dataType.media, after: to.dataType.media });
    }
    if (from.dataType.cardinality !== to.dataType.cardinality) {
      changes.push({
        slot,
        field: 'cardinality',
        before: from.dataType.cardinality,
        after: to.dataType.cardinality,
      });
    }
    const fieldsBefore = describeRequiredFields(from);
    const fieldsAfter = describeRequiredFields(to);
    if (fieldsBefore !== fieldsAfter) {
      changes.push({
        slot,
        field: 'requiredFields',
        before: fieldsBefore,
        after: fieldsAfter,
      });
    }
  }
  return changes;
}

/** The operator-facing one-line reason a contract change was staged instead of applied. */
export function describeOutputContractChanges(changes: readonly OutputContractChange[]): string {
  return changes
    .map((change) => `${change.slot}.${change.field}：${change.before || '无'} → ${change.after || '无'}`)
    .join('；');
}

/** A summary line that still reads as an evolution reason but says what was held back. */
export function contractStagedSummary(summary: string, changes: readonly OutputContractChange[]): string {
  return `${summary}（输出契约变更已降级待确认：${describeOutputContractChanges(changes)}）`;
}

/** A failure-derived candidate is always a review suggestion; say why it was not applied. */
function failureStagedSummary(summary: string, outcome: 'failed' | 'timed_out'): string {
  const label = outcome === 'timed_out' ? '超时' : '失败';
  return `${summary}（来源运行${label}，自动优化已降级待确认，不直接覆盖草稿）`;
}

/** A self-test that could not verify against real data is staged for a human, never applied. */
function degradedStagedSummary(summary: string): string {
  return `${summary}（候选无法在离线环境完成真实数据/调用验证，已降级待人工确认，不自动覆盖草稿）`;
}

/**
 * The output ports a candidate's own SKILL.md frontmatter declares, if it declares any.
 *
 * The apply writes the variant's port contract, but the markdown is what the sandbox's skill
 * runner reads, so a candidate that rewrites `outputs:` there can move the contract even when
 * the variant object carries the frozen one (review P1-6). Only a non-empty declaration counts:
 * an absent `outputs:` key means "keep whatever the variant holds" rather than "no ports".
 */
export function outputsDeclaredBySkillMarkdown(
  skillMarkdown: string,
): PortSpec[] | undefined {
  // Parse failures must surface instead of being mistaken for "declares no outputs": swallowing
  // them would let an unparsable candidate slip through the output-contract comparison.
  const declared = parseSkillManifest(skillMarkdown, 'candidate/SKILL.md').frontmatter.outputs;
  return declared.length === 0 ? undefined : declared;
}

// ---------------------------------------------------------------------------
// Apply / stage + proposal persistence helpers
// ---------------------------------------------------------------------------

let boundDeps: Dependencies | undefined;

/**
 * Bind server deps for callers that use the locked two-argument functions.
 *
 * `registerSkillEvolutionRoutes(api, deps)` calls this automatically; an engine running
 * outside the route module can either call it once at boot or pass `opts.deps`.
 */
export function bindSkillEvolutionDeps(deps: Dependencies): void {
  boundDeps = deps;
}

export function resolveSkillEvolutionDeps(opts?: { deps?: Dependencies }): Dependencies {
  const deps = opts?.deps ?? boundDeps;
  if (deps === undefined) {
    throw new Error(
      'skill evolution runtime is not bound to server deps; call bindSkillEvolutionDeps(deps) or pass opts.deps',
    );
  }
  return deps;
}

export function buildSkillVariantOverride(
  node: StepNode,
  pkg: SkillVariantPackage,
): SkillVariantOverride {
  const skillRef = node.skillRef;
  if (skillRef === undefined) {
    throw new Error(`step "${node.id}" has no skill to derive a variant of`);
  }
  const base = skillRef.variant;
  return {
    baseSkillId: base?.baseSkillId ?? skillRef.skillId,
    baseSkillVersion: base?.baseSkillVersion ?? skillRef.skillVersion,
    variantId: base?.variantId ?? `${node.id}-variant`,
    skillMarkdown: pkg.skillMarkdown,
    scripts: { ...pkg.scripts },
    inputs: base?.inputs ?? node.inputs,
    outputs: base?.outputs ?? node.outputs,
  };
}

function requireStepNode(graph: GraphIR, nodeId: string): StepNode {
  const found = graph.nodes.find((node) => node.id === nodeId);
  if (found === undefined || found.nodeType !== 'step') {
    throw new Error(`step node "${nodeId}" does not exist in graph "${graph.graphId}"`);
  }
  if (found.skillRef === undefined) {
    throw new Error(`step node "${nodeId}" has no skill binding`);
  }
  return found;
}

function newProposalId(): string {
  return `sep-${randomUUID()}`;
}

export type SkillEvolutionProposalRow = typeof skillEvolutionProposals.$inferSelect;

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toSkillEvolutionProposalView(
  row: SkillEvolutionProposalRow,
  extra: { sourceRunId?: string } = {},
): SkillEvolutionProposalView {
  const previousVariant = normalizePackage(row.previousVariant);
  const proposedVariant = normalizePackage(row.proposedVariant);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    baseRevision: row.baseRevision,
    preChangeRevision: row.preChangeRevision,
    previousVariant,
    proposedVariant,
    skillPackageDiff: diffSkillVariants(previousVariant, proposedVariant),
    summary: row.summary,
    status: row.status,
    origin: row.origin,
    ...(row.expiredReason == null ? {} : { expiredReason: row.expiredReason }),
    createdAt: isoString(row.createdAt),
    ...(row.acknowledgedAt == null
      ? {}
      : { acknowledgedAt: isoString(row.acknowledgedAt) }),
    ...(row.sourceAttemptId == null ? {} : { sourceAttemptId: row.sourceAttemptId }),
    ...(extra.sourceRunId == null ? {} : { sourceRunId: extra.sourceRunId }),
    ...(row.definitionFingerprint == null
      ? {}
      : { definitionFingerprint: row.definitionFingerprint }),
    ...(row.baseVariant == null ? {} : { baseVariant: normalizePackage(row.baseVariant) }),
  };
}

export interface InsertProposalInput {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  baseRevision: number;
  preChangeRevision: number;
  previousVariant: SkillVariantPackage;
  proposedVariant: SkillVariantPackage;
  summary: string;
  status: SkillEvolutionProposalStatus;
  /**
   * Fingerprint of the run evidence this proposal answers (Issue #52 stage B). Recorded so
   * the absorb queue can tell "the same old problem revisiting an already fixed version"
   * from "a genuinely new boundary the newest version has not covered yet".
   */
  insightFingerprint?: string;
  /** Step-definition fingerprint at staging / after apply (Issue #68). */
  definitionFingerprint?: string;
  /** Run-snapshot baseline package (Issue #68); `previousVariant` is the real pre-apply draft. */
  baseVariant?: SkillVariantPackage;
  /** Attempt that produced this proposal (Issue #68). */
  sourceAttemptId?: string;
  /** Where this proposal came from (Issue #146). Defaults to `auto_evolution`. */
  origin?: SkillProposalOrigin;
  /** Read marker; omitted for a fresh unread proposal. */
  acknowledgedAt?: Date;
}

export async function insertSkillEvolutionProposal(
  deps: Dependencies,
  input: InsertProposalInput,
): Promise<SkillEvolutionProposalRow> {
  const id = newProposalId();
  // One pending suggestion per node: a candidate staged while an older staged suggestion is
  // still waiting supersedes it in a single statement. Two live pendings would each claim to
  // be "the" suggestion, and adopting the older one afterwards would silently revert the
  // newer variant. An `applied` landing supersedes them too (review P1-6): the old pending was
  // derived from the version this apply just replaced, so leaving it adoptable would let an
  // operator roll the node back to a suggestion the newer variant already superseded.
  if (input.status === 'pending' || input.status === 'applied') {
    await supersedePendingProposals(deps.db, {
      workspaceId: input.workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
    });
  }
  const inserted = await deps.db
    .insert(skillEvolutionProposals)
    .values({
      id,
      workspaceId: input.workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      baseRevision: input.baseRevision,
      preChangeRevision: input.preChangeRevision,
      previousVariant: normalizePackage(input.previousVariant),
      proposedVariant: normalizePackage(input.proposedVariant),
      summary: input.summary,
      status: input.status,
      origin: input.origin ?? 'auto_evolution',
      ...(input.insightFingerprint === undefined
        ? {}
        : { insightFingerprint: input.insightFingerprint }),
      ...(input.definitionFingerprint === undefined
        ? {}
        : { definitionFingerprint: input.definitionFingerprint }),
      ...(input.baseVariant === undefined
        ? {}
        : { baseVariant: normalizePackage(input.baseVariant) }),
      ...(input.sourceAttemptId === undefined
        ? {}
        : { sourceAttemptId: input.sourceAttemptId }),
      ...(input.acknowledgedAt === undefined ? {} : { acknowledgedAt: input.acknowledgedAt }),
    })
    .returning();
  const row = inserted[0];
  if (row === undefined) throw new Error('failed to insert skill evolution proposal');
  return row;
}

export async function loadSkillEvolutionProposal(
  deps: Dependencies,
  workspaceId: string,
  proposalId: string,
): Promise<SkillEvolutionProposalRow | null> {
  const rows = await deps.db
    .select()
    .from(skillEvolutionProposals)
    .where(
      and(
        eq(skillEvolutionProposals.workspaceId, workspaceId),
        eq(skillEvolutionProposals.id, proposalId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function listSkillEvolutionProposals(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeId?: string,
  options: { origin?: SkillProposalOrigin | 'all' } = {},
): Promise<SkillEvolutionProposalRow[]> {
  const scope = [
    eq(skillEvolutionProposals.workspaceId, workspaceId),
    eq(skillEvolutionProposals.graphId, graphId),
  ];
  if (nodeId !== undefined) scope.push(eq(skillEvolutionProposals.nodeId, nodeId));
  // Issue #146 source isolation: the automatic-evolution surface only ever sees
  // `auto_evolution` proposals. Internal callers that must resolve an `applied` row across
  // every origin (restore / degradation) opt out with `origin: 'all'`.
  const origin = options.origin ?? 'auto_evolution';
  if (origin !== 'all') scope.push(eq(skillEvolutionProposals.origin, origin));
  return await deps.db
    .select()
    .from(skillEvolutionProposals)
    .where(and(...scope))
    .orderBy(desc(skillEvolutionProposals.createdAt), desc(skillEvolutionProposals.id));
}

export interface SkillEvolutionProposalStatusUpdate {
  /** Only update when the row is currently in this status (guards double-apply). */
  expectedStatus?: SkillEvolutionProposalStatus;
  /** Replace the stored pre-change snapshot (accepting a staged pending proposal). */
  previousVariant?: SkillVariantPackage;
  /** Replace the stored pre-change revision. */
  preChangeRevision?: number;
  /** Replace the stored step-definition fingerprint (after an applied accept). */
  definitionFingerprint?: string;
}

export async function setSkillEvolutionProposalStatus(
  deps: Dependencies,
  workspaceId: string,
  proposalId: string,
  status: SkillEvolutionProposalStatus,
  update: SkillEvolutionProposalStatusUpdate = {},
): Promise<SkillEvolutionProposalRow | null> {
  const updated = await deps.db
    .update(skillEvolutionProposals)
    .set({
      status,
      ...(update.previousVariant === undefined
        ? {}
        : { previousVariant: normalizePackage(update.previousVariant) }),
      ...(update.preChangeRevision === undefined
        ? {}
        : { preChangeRevision: update.preChangeRevision }),
      ...(update.definitionFingerprint === undefined
        ? {}
        : { definitionFingerprint: update.definitionFingerprint }),
    })
    .where(
      and(
        eq(skillEvolutionProposals.workspaceId, workspaceId),
        eq(skillEvolutionProposals.id, proposalId),
        ...(update.expectedStatus === undefined
          ? []
          : [eq(skillEvolutionProposals.status, update.expectedStatus)]),
      ),
    )
    .returning();
  return updated[0] ?? null;
}

async function loadSourceRunIdMap(
  deps: Dependencies,
  rows: readonly SkillEvolutionProposalRow[],
): Promise<Map<string, string>> {
  const attemptIds = [
    ...new Set(
      rows
        .map((row) => row.sourceAttemptId)
        .filter((id): id is string => typeof id === 'string' && id !== ''),
    ),
  ];
  if (attemptIds.length === 0) return new Map();
  const attempts = await deps.db
    .select({ id: skillEvolutionAttempts.id, runId: skillEvolutionAttempts.runId })
    .from(skillEvolutionAttempts)
    .where(inArray(skillEvolutionAttempts.id, attemptIds));
  return new Map(attempts.map((attempt) => [attempt.id, attempt.runId]));
}

async function viewForRow(
  deps: Dependencies,
  row: SkillEvolutionProposalRow,
  sourceRunIdByAttemptId?: Map<string, string>,
): Promise<SkillEvolutionProposalView> {
  const map = sourceRunIdByAttemptId ?? (await loadSourceRunIdMap(deps, [row]));
  const sourceRunId =
    row.sourceAttemptId == null ? undefined : map.get(row.sourceAttemptId);
  return toSkillEvolutionProposalView(row, sourceRunId === undefined ? {} : { sourceRunId });
}

function sortNewestFirst(rows: readonly SkillEvolutionProposalRow[]): SkillEvolutionProposalRow[] {
  return [...rows].sort((a, b) => {
    const time = isoString(b.createdAt).localeCompare(isoString(a.createdAt));
    return time !== 0 ? time : b.id.localeCompare(a.id);
  });
}

/** Build one node's `{ applied?, pending? }` state from its proposal rows. */
export function nodeStateFromProposalRows(
  nodeId: string,
  rows: readonly SkillEvolutionProposalRow[],
  sourceRunIdByAttemptId?: Map<string, string>,
): SkillEvolutionNodeState {
  const sorted = sortNewestFirst(rows.filter((row) => row.nodeId === nodeId));
  const appliedRow = sorted.find((row) => row.status === 'applied');
  const pendingRow = sorted.find((row) => row.status === 'pending');
  const unreadCount = sorted.filter(
    (row) =>
      (row.status === 'applied' || row.status === 'pending') && row.acknowledgedAt == null,
  ).length;
  const state: SkillEvolutionNodeState = { unreadCount };
  if (appliedRow !== undefined) {
    const applied: SkillEvolutionAppliedState = {
      proposalId: appliedRow.id,
      variantId: `${nodeId}-variant`,
      summary: appliedRow.summary,
      previousVariant: normalizePackage(appliedRow.previousVariant),
      createdAt: isoString(appliedRow.createdAt),
      origin: appliedRow.origin,
    };
    state.applied = applied;
  }
  if (pendingRow !== undefined) {
    const sourceRunId =
      pendingRow.sourceAttemptId == null
        ? undefined
        : sourceRunIdByAttemptId?.get(pendingRow.sourceAttemptId);
    state.pending = toSkillEvolutionProposalView(
      pendingRow,
      sourceRunId === undefined ? {} : { sourceRunId },
    );
  }
  return state;
}

export function buildSkillEvolutionNodeStates(
  graph: GraphIR,
  rows: readonly SkillEvolutionProposalRow[],
  sourceRunIdByAttemptId?: Map<string, string>,
): GetSkillEvolutionStateResponse {
  const stepIds = new Set(
    graph.nodes.filter((node) => node.nodeType === 'step').map((node) => node.id),
  );
  // A row for a deleted node has nothing to render on the canvas; skip it.
  const byNode = new Map<string, SkillEvolutionProposalRow[]>();
  for (const row of rows) {
    if (!stepIds.has(row.nodeId)) continue;
    const list = byNode.get(row.nodeId) ?? [];
    list.push(row);
    byNode.set(row.nodeId, list);
  }
  const nodes: Record<string, SkillEvolutionNodeState> = {};
  for (const [nodeId, nodeRows] of byNode) {
    const state = nodeStateFromProposalRows(nodeId, nodeRows, sourceRunIdByAttemptId);
    if (state.applied !== undefined || state.pending !== undefined) nodes[nodeId] = state;
  }
  return { nodes };
}

interface GraphClaimRow {
  runId: string;
  nodeId: string;
  holder: string | null;
  acquiredAt: Date | null;
  expiresAt: Date | null;
}

const INTERRUPTED_ATTEMPT_REASON_CODE = 'interrupted';
const INTERRUPTED_ATTEMPT_REASON_MESSAGE = '优化已中断（后台进程未完成）';

function claimKey(runId: string, nodeId: string): string {
  return `${runId}\u0000${nodeId}`;
}

/** Keys of `(runId, nodeId)` claims that still have a live holder (holder set, not expired). */
function activeClaimKeySet(claims: readonly GraphClaimRow[], now: number): Set<string> {
  const keys = new Set<string>();
  for (const claim of claims) {
    if (
      claim.holder !== null &&
      claim.expiresAt !== null &&
      claim.expiresAt.getTime() > now
    ) {
      keys.add(claimKey(claim.runId, claim.nodeId));
    }
  }
  return keys;
}

/**
 * Normalise a `running` attempt whose claim no longer has a live holder into the terminal
 * `interrupted` failed view (P1-3). A crashed background process must not stay "优化中"
 * forever in the state/records read models.
 */
function toAttemptViewWithClaims(
  row: typeof skillEvolutionAttempts.$inferSelect,
  activeClaimKeys: ReadonlySet<string>,
): SkillEvolutionAttemptView {
  const view = toSkillEvolutionAttemptView(row);
  if (row.status !== 'running' || activeClaimKeys.has(claimKey(row.runId, row.nodeId))) {
    return view;
  }
  return {
    ...view,
    status: 'failed',
    reasonCode: INTERRUPTED_ATTEMPT_REASON_CODE,
    reasonMessage: INTERRUPTED_ATTEMPT_REASON_MESSAGE,
  };
}

function attemptStatusWithClaims(
  row: typeof skillEvolutionAttempts.$inferSelect,
  activeClaimKeys: ReadonlySet<string>,
): typeof skillEvolutionAttempts.$inferSelect['status'] {
  if (row.status === 'running' && !activeClaimKeys.has(claimKey(row.runId, row.nodeId))) {
    return 'failed';
  }
  return row.status;
}

async function loadGraphClaims(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeId?: string,
): Promise<GraphClaimRow[]> {
  let runIds: string[] | undefined;
  try {
    const rows = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, workspaceId), eq(runs.graphId, graphId)));
    runIds = rows.map((row) => row.id);
  } catch {
    // Hand-built route test schemas may not create `runs`; fall back to node-scoped claims.
    runIds = undefined;
  }
  if (runIds !== undefined && runIds.length === 0) return [];
  const scope = [
    ...(nodeId === undefined ? [] : [eq(skillEvolutionClaims.nodeId, nodeId)]),
    ...(runIds === undefined ? [] : [inArray(skillEvolutionClaims.runId, runIds)]),
  ];
  if (scope.length === 0 && runIds !== undefined) return [];
  const base = deps.db
    .select({
      runId: skillEvolutionClaims.runId,
      nodeId: skillEvolutionClaims.nodeId,
      holder: skillEvolutionClaims.holder,
      acquiredAt: skillEvolutionClaims.acquiredAt,
      expiresAt: skillEvolutionClaims.expiresAt,
    })
    .from(skillEvolutionClaims);
  const rows = scope.length === 0 ? await base : await base.where(and(...scope));
  return rows as GraphClaimRow[];
}

async function loadRunningAttemptsForGraph(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeId?: string,
): Promise<Map<string, typeof skillEvolutionAttempts.$inferSelect>> {
  const scope = [
    eq(skillEvolutionAttempts.workspaceId, workspaceId),
    eq(skillEvolutionAttempts.graphId, graphId),
    eq(skillEvolutionAttempts.status, 'running'),
    ...(nodeId === undefined ? [] : [eq(skillEvolutionAttempts.nodeId, nodeId)]),
  ];
  const rows = await deps.db
    .select()
    .from(skillEvolutionAttempts)
    .where(and(...scope))
    .orderBy(desc(skillEvolutionAttempts.createdAt), desc(skillEvolutionAttempts.id));
  const map = new Map<string, typeof skillEvolutionAttempts.$inferSelect>();
  for (const row of rows) {
    if (!map.has(row.nodeId)) map.set(row.nodeId, row);
  }
  return map;
}

/** Per-node attempt bundle: newest-first views (≤20) plus a whole-table unread count. */
interface NodeAttemptViews {
  attempts: SkillEvolutionAttemptView[];
  unreadFailed: number;
  /** Newest non-`skipped` view across ALL rows, even beyond the 20-row window. */
  latestNonSkipped?: SkillEvolutionAttemptView;
}

const SKILL_EVOLUTION_ATTEMPT_VIEW_LIMIT = 20;

/**
 * Load the recent attempts of one node (or of the whole graph) in a single statement.
 *
 * One `graph_id`-scoped read keeps a node with a history of failures from costing one query
 * per node; the newest-first order means the per-node cap keeps the newest 20 rows.
 */
async function loadAttemptViewsByNode(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeIds: readonly string[],
  claims: readonly GraphClaimRow[] = [],
): Promise<Map<string, NodeAttemptViews>> {
  if (nodeIds.length === 0) return new Map();
  const now = Date.now();
  const activeClaimKeys = activeClaimKeySet(claims, now);
  const scope = [
    eq(skillEvolutionAttempts.workspaceId, workspaceId),
    eq(skillEvolutionAttempts.graphId, graphId),
    inArray(skillEvolutionAttempts.nodeId, [...nodeIds]),
  ];
  const rows = await deps.db
    .select()
    .from(skillEvolutionAttempts)
    .where(and(...scope))
    .orderBy(desc(skillEvolutionAttempts.createdAt), desc(skillEvolutionAttempts.id));
  const byNode = new Map<string, NodeAttemptViews>();
  for (const row of rows) {
    const entry = byNode.get(row.nodeId) ?? { attempts: [], unreadFailed: 0 };
    const view = toAttemptViewWithClaims(row, activeClaimKeys);
    if (entry.attempts.length < SKILL_EVOLUTION_ATTEMPT_VIEW_LIMIT) {
      entry.attempts.push(view);
    }
    // Find the newest non-skipped row before truncating to 20 (P2-1): 20 skipped rows after a
    // failure must not hide the failure from `latestAttempt`.
    if (entry.latestNonSkipped === undefined && view.status !== 'skipped') {
      entry.latestNonSkipped = view;
    }
    if (attemptStatusWithClaims(row, activeClaimKeys) === 'failed' && row.acknowledgedAt == null) {
      entry.unreadFailed += 1;
    }
    byNode.set(row.nodeId, entry);
  }
  return byNode;
}

function decorateSkillEvolutionState(
  nodes: Record<string, SkillEvolutionNodeState>,
  claims: readonly GraphClaimRow[],
  runningAttempts: ReadonlyMap<string, typeof skillEvolutionAttempts.$inferSelect>,
  attemptsByNode: ReadonlyMap<string, NodeAttemptViews>,
): void {
  const now = Date.now();
  const claimsByNode = new Map<string, GraphClaimRow[]>();
  for (const claim of claims) {
    const list = claimsByNode.get(claim.nodeId) ?? [];
    list.push(claim);
    claimsByNode.set(claim.nodeId, list);
  }
  const nodeIds = new Set<string>([
    ...Object.keys(nodes),
    ...claimsByNode.keys(),
    ...attemptsByNode.keys(),
  ]);
  for (const nodeId of nodeIds) {
    const state = nodes[nodeId] ?? { unreadCount: 0 };
    const nodeClaims = (claimsByNode.get(nodeId) ?? []).slice().sort((left, right) => {
      const lt = left.acquiredAt == null ? 0 : left.acquiredAt.getTime();
      const rt = right.acquiredAt == null ? 0 : right.acquiredAt.getTime();
      return rt - lt;
    });
    const active = nodeClaims.find(
      (claim) =>
        claim.holder !== null &&
        claim.expiresAt !== null &&
        claim.expiresAt.getTime() > now,
    );
    // Only the newest claim (acquired_at desc) may report `lastInterrupted`, and only when it
    // expired with no later finalised activity for the node (P1-3).
    const latestClaim = nodeClaims[0];
    const expired =
      active === undefined &&
      latestClaim !== undefined &&
      latestClaim.holder !== null &&
      latestClaim.expiresAt !== null &&
      latestClaim.expiresAt.getTime() <= now
        ? latestClaim
        : undefined;
    const attempt = runningAttempts.get(nodeId);
    const attemptViews = attemptsByNode.get(nodeId);
    if (active !== undefined) {
      state.running = {
        attemptId: attempt?.id ?? '',
        startedAt: isoString(attempt?.createdAt ?? active.acquiredAt ?? new Date()),
      };
    } else if (expired !== undefined) {
      const expiredAcquiredMs = expired.acquiredAt?.getTime() ?? 0;
      const hasLaterFinalizedEvent =
        (state.applied !== undefined && Date.parse(state.applied.createdAt) > expiredAcquiredMs) ||
        (state.pending !== undefined && Date.parse(state.pending.createdAt) > expiredAcquiredMs) ||
        (attemptViews?.attempts ?? []).some(
          (view) =>
            view.status !== 'skipped' &&
            // The crashed attempt itself is the interrupted outcome, not a later event.
            !(
              view.status === 'failed' &&
              view.reasonCode === INTERRUPTED_ATTEMPT_REASON_CODE &&
              view.runId === expired.runId
            ) &&
            Date.parse(view.createdAt) > expiredAcquiredMs,
        ) ||
        nodeClaims.some(
          (claim) =>
            claim !== expired &&
            claim.holder === null &&
            (claim.acquiredAt?.getTime() ?? 0) > expiredAcquiredMs,
        );
      if (!hasLaterFinalizedEvent) {
        const acquiredAt = expired.acquiredAt ?? new Date();
        const expiredAt = expired.expiresAt ?? new Date();
        state.running = {
          attemptId: attempt?.id ?? '',
          startedAt: isoString(attempt?.createdAt ?? acquiredAt),
          lastInterrupted: {
            acquiredAt: isoString(acquiredAt),
            expiredAt: isoString(expiredAt),
          },
        };
      }
    }
    if (attemptViews !== undefined && attemptViews.attempts.length > 0) {
      // `latestAttempt` drives the canvas card's four states. A `skipped` row is a guard
      // footprint (e.g. `min_interval` right after a failed attempt), not an execution
      // outcome; letting it win would hide the failure the operator still has to read.
      if (attemptViews.latestNonSkipped !== undefined) {
        state.latestAttempt = attemptViews.latestNonSkipped;
      }
      state.attempts = attemptViews.attempts;
      // The proposal rows contributed their own applied/pending unread count above; a failed
      // attempt has no proposal row, so it is added here (never double counted).
      state.unreadCount = (state.unreadCount ?? 0) + attemptViews.unreadFailed;
    }
    if (
      state.applied !== undefined ||
      state.pending !== undefined ||
      state.running !== undefined ||
      state.latestAttempt !== undefined ||
      state.attempts !== undefined ||
      (state.unreadCount ?? 0) > 0
    ) {
      nodes[nodeId] = state;
    }
  }
}

export async function computeSkillEvolutionState(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  graph: GraphIR,
): Promise<GetSkillEvolutionStateResponse> {
  const rows = await listSkillEvolutionProposals(deps, workspaceId, graphId);
  const stepIds = graph.nodes
    .filter((node) => node.nodeType === 'step')
    .map((node) => node.id);
  const claims = await loadGraphClaims(deps, workspaceId, graphId);
  const [sourceRunIdByAttemptId, runningAttempts, attemptsByNode] = await Promise.all([
    loadSourceRunIdMap(deps, rows),
    loadRunningAttemptsForGraph(deps, workspaceId, graphId),
    loadAttemptViewsByNode(deps, workspaceId, graphId, stepIds, claims),
  ]);
  const response = buildSkillEvolutionNodeStates(graph, rows, sourceRunIdByAttemptId);
  decorateSkillEvolutionState(response.nodes, claims, runningAttempts, attemptsByNode);
  return response;
}

export async function loadSkillEvolutionNodeState(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeId: string,
): Promise<SkillEvolutionNodeState> {
  const rows = await listSkillEvolutionProposals(deps, workspaceId, graphId, nodeId);
  const claims = await loadGraphClaims(deps, workspaceId, graphId, nodeId);
  const [sourceRunIdByAttemptId, runningAttempts, attemptsByNode] = await Promise.all([
    loadSourceRunIdMap(deps, rows),
    loadRunningAttemptsForGraph(deps, workspaceId, graphId, nodeId),
    loadAttemptViewsByNode(deps, workspaceId, graphId, [nodeId], claims),
  ]);
  const state = nodeStateFromProposalRows(nodeId, rows, sourceRunIdByAttemptId);
  decorateSkillEvolutionState({ [nodeId]: state }, claims, runningAttempts, attemptsByNode);
  return state;
}

// ---------------------------------------------------------------------------
// Records list / detail / mark-read (Issue #68)
// ---------------------------------------------------------------------------

export interface ListSkillEvolutionRecordsParams {
  graphId: string;
  cursor?: string;
  unreadOnly?: boolean;
  /** Optional per-page size (not part of the locked request contract; defaults to 20). */
  limit?: number;
}

type SkillEvolutionRecord = ListSkillEvolutionRecordsResponse['records'][number];

/**
 * A record is unread when neither the proposal nor the attempt it represents has been
 * acknowledged. Applied/pending proposals and failed attempts are the user-visible rows;
 * an ignored/rolled-back proposal or a `skipped` attempt never counts.
 */
function isUnreadRecord(record: SkillEvolutionRecord): boolean {
  if (record.kind === 'proposal') {
    return (
      (record.status === 'applied' || record.status === 'pending') &&
      record.acknowledgedAt === undefined
    );
  }
  return record.status === 'failed' && record.acknowledgedAt === undefined;
}

function compareRecordNewestFirst(a: SkillEvolutionRecord, b: SkillEvolutionRecord): number {
  const time = b.createdAt.localeCompare(a.createdAt);
  return time !== 0 ? time : b.id.localeCompare(a.id);
}

/**
 * The attempts that are records in their own right: failed (no proposal row exists) and
 * running (in flight). `applied`/`pending`/`skipped` attempts are deliberately excluded so
 * they never duplicate the proposal row they hang off.
 */
async function loadRecordAttemptRows(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
): Promise<Array<typeof skillEvolutionAttempts.$inferSelect>> {
  return await deps.db
    .select()
    .from(skillEvolutionAttempts)
    .where(
      and(
        eq(skillEvolutionAttempts.workspaceId, workspaceId),
        eq(skillEvolutionAttempts.graphId, graphId),
        inArray(skillEvolutionAttempts.status, ['failed', 'running']),
      ),
    )
    .orderBy(desc(skillEvolutionAttempts.createdAt), desc(skillEvolutionAttempts.id));
}

export async function listSkillEvolutionRecords(
  deps: Dependencies,
  workspaceId: string,
  params: ListSkillEvolutionRecordsParams,
): Promise<ListSkillEvolutionRecordsResponse> {
  const [proposalRows, attemptRows, claims] = await Promise.all([
    listSkillEvolutionProposals(deps, workspaceId, params.graphId),
    loadRecordAttemptRows(deps, workspaceId, params.graphId),
    loadGraphClaims(deps, workspaceId, params.graphId),
  ]);
  const activeClaimKeys = activeClaimKeySet(claims, Date.now());
  const sourceRunIdByAttemptId = await loadSourceRunIdMap(deps, proposalRows);
  const records: SkillEvolutionRecord[] = proposalRows.map((row) => {
    const sourceRunId =
      row.sourceAttemptId == null
        ? undefined
        : sourceRunIdByAttemptId.get(row.sourceAttemptId);
    return {
      kind: 'proposal',
      ...toSkillEvolutionProposalView(
        row,
        sourceRunId === undefined ? {} : { sourceRunId },
      ),
    };
  });
  for (const row of attemptRows) {
    records.push({ kind: 'attempt', ...toAttemptViewWithClaims(row, activeClaimKeys) });
  }
  records.sort(compareRecordNewestFirst);
  const filtered = params.unreadOnly === true ? records.filter(isUnreadRecord) : records;
  const parsedCursor = Number(params.cursor ?? '0');
  const offset = Number.isInteger(parsedCursor) && parsedCursor > 0 ? parsedCursor : 0;
  const requestedLimit = params.limit ?? 20;
  const limit =
    Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 100)
      : 20;
  const page = filtered.slice(offset, offset + limit);
  const hasMore = filtered.length > offset + limit;
  return {
    records: page,
    ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
  };
}

export async function getSkillEvolutionRecord(
  deps: Dependencies,
  workspaceId: string,
  id: string,
): Promise<GetSkillEvolutionRecordResponse | null> {
  // `sea:` ids are execution attempts; `sep-` ids are proposals.
  if (id.startsWith('sea:')) {
    const rows = await deps.db
      .select()
      .from(skillEvolutionAttempts)
      .where(
        and(
          eq(skillEvolutionAttempts.workspaceId, workspaceId),
          eq(skillEvolutionAttempts.id, id),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined) return null;
    const claims = await loadGraphClaims(deps, workspaceId, row.graphId, row.nodeId);
    const activeClaimKeys = activeClaimKeySet(claims, Date.now());
    return { record: { kind: 'attempt', ...toAttemptViewWithClaims(row, activeClaimKeys) } };
  }
  const row = await loadSkillEvolutionProposal(deps, workspaceId, id);
  if (row === null) return null;
  return { record: { kind: 'proposal', ...(await viewForRow(deps, row)) } };
}

export async function markSkillEvolutionProposalsRead(
  deps: Dependencies,
  params: { workspaceId: string; ids?: string[]; graphId?: string },
): Promise<MarkSkillEvolutionRecordsReadResponse> {
  if (params.ids !== undefined && params.ids.length === 0) return { updated: 0 };
  if (
    params.ids === undefined &&
    (params.graphId === undefined || params.graphId === '')
  ) {
    return { updated: 0 };
  }
  const now = new Date();
  const proposalFilters = [
    eq(skillEvolutionProposals.workspaceId, params.workspaceId),
    isNull(skillEvolutionProposals.acknowledgedAt),
  ];
  const attemptFilters = [
    eq(skillEvolutionAttempts.workspaceId, params.workspaceId),
    isNull(skillEvolutionAttempts.acknowledgedAt),
    // Failed attempts are unread records; a stale `running` attempt normalises to an
    // interrupted failed record too, so it must be markable as read (P1-3).
    inArray(skillEvolutionAttempts.status, ['failed', 'running']),
  ];
  if (params.ids !== undefined) {
    // Explicit ids may name either a `sep-` proposal or a `sea:` attempt; each table marks
    // only the ids it owns.
    proposalFilters.push(inArray(skillEvolutionProposals.id, params.ids));
    attemptFilters.push(inArray(skillEvolutionAttempts.id, params.ids));
  } else {
    // Mark-all reads the same set the list shows as unread: applied/pending proposals and
    // failed attempts of the graph.
    const graphId = params.graphId ?? '';
    proposalFilters.push(
      eq(skillEvolutionProposals.graphId, graphId),
      inArray(skillEvolutionProposals.status, ['applied', 'pending']),
    );
    attemptFilters.push(eq(skillEvolutionAttempts.graphId, graphId));
  }
  const [proposalsUpdated, candidateAttempts] = await Promise.all([
    deps.db
      .update(skillEvolutionProposals)
      .set({ acknowledgedAt: now })
      .where(and(...proposalFilters))
      .returning({ id: skillEvolutionProposals.id }),
    deps.db
      .select({
        id: skillEvolutionAttempts.id,
        runId: skillEvolutionAttempts.runId,
        nodeId: skillEvolutionAttempts.nodeId,
        graphId: skillEvolutionAttempts.graphId,
        status: skillEvolutionAttempts.status,
      })
      .from(skillEvolutionAttempts)
      .where(and(...attemptFilters)),
  ]);
  const runningGraphIds = [
    ...new Set(
      candidateAttempts
        .filter((row) => row.status === 'running')
        .map((row) => row.graphId),
    ),
  ];
  const activeKeysByGraph = new Map<string, Set<string>>();
  await Promise.all(
    runningGraphIds.map(async (graphId) => {
      const claims = await loadGraphClaims(deps, params.workspaceId, graphId);
      activeKeysByGraph.set(graphId, activeClaimKeySet(claims, Date.now()));
    }),
  );
  const targetAttemptIds = candidateAttempts
    .filter((row) => {
      if (row.status === 'failed') return true;
      const activeKeys = activeKeysByGraph.get(row.graphId);
      return activeKeys === undefined || !activeKeys.has(claimKey(row.runId, row.nodeId));
    })
    .map((row) => row.id);
  const attemptsUpdated =
    targetAttemptIds.length === 0
      ? []
      : await deps.db
          .update(skillEvolutionAttempts)
          .set({ acknowledgedAt: now })
          .where(
            and(
              eq(skillEvolutionAttempts.workspaceId, params.workspaceId),
              isNull(skillEvolutionAttempts.acknowledgedAt),
              inArray(skillEvolutionAttempts.id, targetAttemptIds),
            ),
          )
          .returning({ id: skillEvolutionAttempts.id });
  return { updated: proposalsUpdated.length + attemptsUpdated.length };
}

export async function latestAppliedSkillEvolutionProposal(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeId: string,
  options: { origin?: SkillProposalOrigin | 'all' } = {},
): Promise<SkillEvolutionProposalRow | null> {
  // Issue #146: callers that drive automatic optimisation (degradation fallback) must restrict
  // to `auto_evolution` so an applied `step_fix` can never masquerade as an auto baseline. The
  // default stays `'all'` for callers that legitimately resolve any applied proposal (the
  // step-edit appliedFix panel, restore).
  const rows = await listSkillEvolutionProposals(deps, workspaceId, graphId, nodeId, {
    origin: options.origin ?? 'all',
  });
  return sortNewestFirst(rows).find((row) => row.status === 'applied') ?? null;
}

/**
 * Apply a candidate through `mutateDraft` at CAS `baseRevision`, or stage it as `pending` when
 * the operator edited the draft while the gates were running.
 *
 * The CAS baseline is `opts.expectedBaseRevision` when the caller supplies the revision it
 * read `previousVariant` at, otherwise the draft revision observed when this call starts.
 * Either way a draft that has moved past that baseline makes the candidate `pending` rather
 * than applied: when the caller's baseline is already stale the check happens before any
 * mutation (a manual edit landed while the model/gates ran, e.g. during the container
 * self-test), and a conflict on the mutation itself (`revision_conflict`) records the
 * proposal at the conflict revision. The draft is never overwritten in either case. A
 * successful apply records `applied` with the pre-change snapshot and the undo row's
 * pre-change revision, then returns the final status and proposal id.
 */
export async function applyOrStageSkillEvolution(
  candidate: SkillEvolutionCandidate,
  opts: ApplySkillEvolutionOptions,
): Promise<{ status: 'applied' | 'pending'; proposalId: string; revision?: number }> {
  const deps = resolveSkillEvolutionDeps(opts);
  const workspaceId = candidate.workspaceId;
  const draftBefore = await deps.workbench.load(deps.config.workspaceId, candidate.graphId);
  if (draftBefore === null) throw new DraftMissing();
  const baseRevision = opts.expectedBaseRevision ?? draftBefore.revision;
  // Fail fast before spending a container boot on a node that cannot carry a variant.
  const nodeBefore = requireStepNode(draftBefore.graph, candidate.nodeId);
  // Issue #68: `previous_variant` is now the real pre-apply draft package, while the run's
  // frozen snapshot baseline is stored separately in `base_variant`.
  const snapshotBaseline = normalizePackage(candidate.previousVariant);
  const draftNodeVariant = nodeBefore.skillRef?.variant;
  const preApplyDraftPackage = normalizePackage(
    draftNodeVariant === undefined
      ? undefined
      : {
          skillMarkdown: draftNodeVariant.skillMarkdown,
          scripts: { ...(draftNodeVariant.scripts ?? {}) },
        },
  );
  const proposedVariant = normalizePackage(candidate.proposedVariant);
  const preApplyFingerprint = computeStepDefinitionFingerprint(nodeBefore);

  /**
   * Stage the candidate without touching the draft.
   *
   * Used by every reason an instant apply is forbidden — a contract change, a manual edit, a
   * draft that moved while the model ran. Returning `revision` is what lets the caller record
   * the runtime variant override against the draft state the decision was made at.
   */
  const stagePending = async (
    summary: string,
    preChangeRevision = draftBefore.revision,
    // A CAS loss records the proposal at the revision the operator's edit created, so a later
    // explicit accept baselines on the draft that won rather than the stale one.
    baseRevisionOverride = baseRevision,
  ): Promise<{ status: 'pending'; proposalId: string; revision?: number }> => {
    const row = await insertSkillEvolutionProposal(deps, {
      workspaceId,
      graphId: candidate.graphId,
      nodeId: candidate.nodeId,
      baseRevision: baseRevisionOverride,
      preChangeRevision,
      previousVariant: preApplyDraftPackage,
      proposedVariant,
      summary,
      status: 'pending',
      ...(opts.insightFingerprint === undefined
        ? {}
        : { insightFingerprint: opts.insightFingerprint }),
      definitionFingerprint: preApplyFingerprint,
      baseVariant: snapshotBaseline,
      ...(opts.sourceAttemptId === undefined ? {} : { sourceAttemptId: opts.sourceAttemptId }),
    });
    return {
      status: 'pending' as const,
      proposalId: row.id,
      revision: preChangeRevision,
    };
  };

  // Hard red line (Issue #52 stage B): a batch's output data contract is frozen for as long as
  // it runs. A suggestion that would change media/cardinality/requiredFields is staged for the
  // operator instead of applied — no model retry can fix it, because the model does not author
  // the port contract.
  //
  // Two comparisons (review P1-6): the apply's own port contract against the run's frozen one,
  // and the ports the candidate's SKILL.md frontmatter declares against the ones the previous
  // markdown declared. The sandbox reads that file, so a rewritten `outputs:` block moves the
  // contract even when the variant object still carries the frozen ports; comparing declaration
  // to declaration keeps the check independent of whether the two sources ever agreed.
  // An absent declaration means "keep the variant's ports", so the fallback is what the apply
  // would write; that keeps a candidate that never touches `outputs:` from reporting a change.
  const declarationFallback = candidate.proposedOutputs ?? nodeBefore.outputs;
  let proposedDeclared: PortSpec[] | undefined;
  try {
    proposedDeclared = outputsDeclaredBySkillMarkdown(proposedVariant.skillMarkdown);
  } catch (error) {
    // A caller that supplied an already-ok `gateResult` can still hand us an unparsable
    // candidate. Report it through the same structured gate channel instead of letting the
    // manifest exception bypass the apply/stage boundary.
    const detail = error instanceof Error ? error.message : String(error);
    throw new SkillEvolutionGateError([
      {
        gate: 'syntax',
        message: scrubGateText(`候选 SKILL.md frontmatter 解析失败：${detail}`, opts.knownOneTimeValues),
      },
    ]);
  }
  let baselineDeclared: PortSpec[] | undefined;
  try {
    baselineDeclared = outputsDeclaredBySkillMarkdown(snapshotBaseline.skillMarkdown);
  } catch {
    // Legacy body-only snapshots are valid historical data and cannot declare ports. Falling
    // back to the ports the apply would write keeps the declaration-vs-apply comparison
    // active: a candidate that rewrites `outputs:` still cannot bypass the frozen contract.
    baselineDeclared = undefined;
  }
  const contractChanges = [
    ...detectOutputContractChanges(
      candidate.runtimeOutputs ?? nodeBefore.outputs,
      candidate.proposedOutputs,
    ),
    ...detectOutputContractChanges(
      baselineDeclared ?? declarationFallback,
      proposedDeclared ?? declarationFallback,
    ),
  ];
  if (contractChanges.length > 0) {
    return await stagePending(contractStagedSummary(candidate.summary, contractChanges));
  }
  if (opts.manualEditDetected === true) {
    return await stagePending(candidate.summary);
  }
  // Issue #93: a skill step that mounts external MCP servers is force-staged proposal-only.
  // Gate 3 is an offline replay that cannot re-run a live external MCP call, so an automated
  // apply would ship a variant the gates could not actually validate. Stage it for the operator
  // (no draft write, no auto-apply) instead of silently applying it. Non-MCP skills keep the
  // existing contract/manual-edit/gate/apply behaviour untouched.
  // Issue #93 / #109 L3: a step that mounts external MCP servers, or whose skill declares a
  // browser or qualified `mcp__*` tool, cannot be replayed offline in Gate 3. Keep the static
  // gates and stage the candidate for the operator only — and re-run those static gates here
  // (with frontmatter required) so a direct caller supplying an `ok` gateResult cannot smuggle a
  // credential / syntax / .sh / over-budget candidate straight into `pending`.
  const usesMcpMount = nodeBefore.mcpServers !== undefined && nodeBefore.mcpServers.length > 0;
  const usesExternalTools =
    variantDeclaresExternalTools(candidate.previousVariant.skillMarkdown) ||
    variantDeclaresExternalTools(proposedVariant.skillMarkdown);
  if (usesMcpMount || usesExternalTools) {
    const staticFailures = await evaluateStaticGates(
      proposedVariant,
      opts.knownOneTimeValues,
      candidate.previousVariant,
      {
        requireFrontmatter: true,
        enforceStableSegmentsAndBudget: opts.enforceCandidateQuality === true,
      },
    );
    if (staticFailures.length > 0) throw new SkillEvolutionGateError(staticFailures);
    const label = usesExternalTools
      ? '该步骤依赖真实浏览器/MCP 交互，离线自测无法重放其真实调用'
      : '该步骤已挂载外部 MCP 服务器，离线自测无法重放其真实调用';
    return await stagePending(
      `${candidate.summary}（${label}，本次只生成提案，需人工确认后再应用）`,
    );
  }

  // Gates run after the cheap contract/manual-edit checks: a contract change or an operator
  // edit is staged pending without paying for Gate 3's container boot. A malformed candidate
  // markdown is still converted to a structured syntax gate failure above, never a raw throw.
  const gateResult =
    opts.gateResult?.ok === true
      ? opts.gateResult
      : await evaluateSkillEvolutionGates(candidate, opts);
  if (!gateResult.ok) throw new SkillEvolutionGateError(gateResult.failures);

  // Issue #109 L3: a self-test that degraded (missing real input / script cannot run on empty
  // input) must not auto-overwrite the live skill. Stage it pending for a human decision.
  if (gateResult.summary?.selftestDegraded === true) {
    return await stagePending(degradedStagedSummary(candidate.summary));
  }

  // Failure never silently overwrites the operator's draft: a candidate derived from a
  // `failed`/`timed_out` attempt (i.e. an internal skill/script failure; non-skill noise never
  // reaches evolution) is staged for explicit review even when every gate passes.
  const sourceOutcome = candidate.sourceOutcome ?? opts.sourceOutcome;
  if (sourceOutcome === 'failed' || sourceOutcome === 'timed_out') {
    return await stagePending(failureStagedSummary(candidate.summary, sourceOutcome));
  }

  // The candidate was derived from the variant as it stood at `expectedBaseRevision`.
  // Applying it on a draft that has since moved would overwrite whatever the operator
  // changed in between, so stage it for the operator instead of applying it.
  if (opts.expectedBaseRevision !== undefined) {
    const draftNow = await deps.workbench.load(deps.config.workspaceId, candidate.graphId);
    if (draftNow === null) throw new DraftMissing();
    if (draftNow.revision !== opts.expectedBaseRevision) {
      return await stagePending(candidate.summary);
    }
  }

  const mutation = {
    kind: 'updateStep' as const,
    nodeId: candidate.nodeId,
    patch: {
      variant: buildSkillVariantOverride(nodeBefore, proposedVariant),
    },
  };

  let appliedRevision: number | undefined;
  let appliedFingerprint = preApplyFingerprint;
  try {
    const applied = await mutateDraft(deps, {
      graphId: candidate.graphId,
      baseRevision,
      mutations: [mutation],
      label: 'skill evolution apply',
      variantOrigin: 'auto_evolution',
      changeSummary: candidate.summary,
    });
    appliedRevision = applied.revision;
    const appliedNode = applied.graph.nodes.find(
      (node): node is StepNode => node.id === candidate.nodeId && node.nodeType === 'step',
    );
    if (appliedNode !== undefined) {
      appliedFingerprint = computeStepDefinitionFingerprint(appliedNode);
    }
  } catch (error) {
    if (error instanceof RevisionConflict) {
      // The operator's manual edit wins. Stage the proposal against the current revision so
      // accepting it later still has to pass the same CAS check.
      return await stagePending(candidate.summary, error.revision, error.revision);
    }
    throw error;
  }

  const row = await insertSkillEvolutionProposal(deps, {
    workspaceId,
    graphId: candidate.graphId,
    nodeId: candidate.nodeId,
    baseRevision,
    preChangeRevision: baseRevision,
    previousVariant: preApplyDraftPackage,
    proposedVariant,
    summary: candidate.summary,
    status: 'applied',
    ...(opts.insightFingerprint === undefined
      ? {}
      : { insightFingerprint: opts.insightFingerprint }),
    definitionFingerprint: appliedFingerprint,
    baseVariant: snapshotBaseline,
    ...(opts.sourceAttemptId === undefined ? {} : { sourceAttemptId: opts.sourceAttemptId }),
  });
  return {
    status: 'applied',
    proposalId: row.id,
    ...(appliedRevision === undefined ? {} : { revision: appliedRevision }),
  };
}
