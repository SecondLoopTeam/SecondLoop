import type { GraphIR } from '@secondloop/core';

/**
 * Turn a raw validator/runtime reason into operator-readable Chinese.
 *
 * The build backend's `validation`/`repair_round` reasons are the validator's own strings:
 * many are English (`nodes a -> b form a cycle with no loop edge`), and even the Chinese
 * ones embed internal node/edge ids. Showing those in the recovery card or dock would leak
 * implementation details and read as a stack trace, so every user-facing reason goes through
 * here: known shapes become plain Chinese that names the step by its **display label**, and
 * anything unrecognised falls back to a gentle Chinese sentence instead of raw English.
 */

export type NodeLabelMap = ReadonlyMap<string, string>;

/** Map node id → display label, falling back to "步骤 N" for unlabeled nodes. */
export function nodeLabelsFromGraph(graph: GraphIR | null | undefined): Map<string, string> {
  const labels = new Map<string, string>();
  if (graph === null || graph === undefined) return labels;
  graph.nodes.forEach((node, index) => {
    const label =
      typeof node.label === 'string' && node.label.trim() !== ''
        ? node.label.trim()
        : `步骤 ${String(index + 1)}`;
    labels.set(node.id, label);
  });
  return labels;
}

const FALLBACK = '自动校验发现当前草稿存在结构或类型问题，将尝试自动修复，请稍候或补充说明后重试。';

/** Words that only appear in raw English validator errors, never in a node display label. */
const ENGLISH_ERROR_WORDS =
  /\b(?:does not|must be|declares|binds|exists|expected|invalid|missing|unknown|cannot|could|well formed|form a cycle|already|not a|is a|has no|has an|sources|targets|loops|slot|edge|node|step)\b/i;

function labelFor(id: string, labels: NodeLabelMap): string {
  return labels.get(id) ?? '相关步骤';
}

function portWord(kind: string): string {
  return kind.toLowerCase().startsWith('in') ? '输入' : '输出';
}

/** Replace known ids (in any quoting style) with their display labels. */
function substituteKnownIds(text: string, labels: NodeLabelMap): string {
  let result = text;
  const entries = [...labels.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const [id, label] of entries) {
    if (id.trim() === '') continue;
    result = result.split(`「${id}」`).join(`「${label}」`);
    result = result.split(`"${id}"`).join(`「${label}」`);
    result = result.split(`'${id}'`).join(`「${label}」`);
    result = result.split(`\`${id}\``).join(`「${label}」`);
    result = result.split(id).join(label);
  }
  return result;
}

function humanizeSegment(raw: string, labels: NodeLabelMap): string {
  const segment = raw.trim();
  if (segment === '') return '';

  // A mutation batch rejected by the structural validator wraps several issue strings.
  const wrapped = /^the resulting graph is not well formed:\s*(.+)$/i.exec(segment);
  if (wrapped !== null) {
    const parts = (wrapped[1] ?? '')
      .split(/;\s*/)
      .map((part) => humanizeSegment(part, labels))
      .filter((part) => part !== '');
    return parts.length > 0 ? [...new Set(parts)].join('；') : FALLBACK;
  }

  const cycle = /nodes?\s+(.+?)\s+form a cycle with no loop edge/i.exec(segment);
  if (cycle !== null) {
    const chain = (cycle[1] ?? '')
      .split('->')
      .map((id) => labelFor(id.trim(), labels))
      .filter((label) => label !== '');
    return chain.length > 1
      ? `检测到步骤 ${chain.join(' → ')} 之间存在未设置循环条件的回环，流程无法正常结束`
      : '检测到步骤间存在未设置循环条件的回环，流程无法正常结束';
  }

  const bindsSlot = /binds slot\s+"[^"]*",?\s+which step\s+"([^"]+)"\s+does not declare as an?\s+(input|output)/i.exec(
    segment,
  );
  if (bindsSlot !== null) {
    return `存在连线绑定了步骤「${labelFor(bindsSlot[1] ?? '', labels)}」未声明的${portWord(bindsSlot[2] ?? 'output')}端口，请检查端口名称或步骤配置`;
  }

  const missingEdgeEnd = /edge\s+"[^"]*"\s+(sources|targets)\s+missing node\s+"([^"]+)"/i.exec(segment);
  if (missingEdgeEnd !== null) {
    const side = (missingEdgeEnd[1] ?? '').toLowerCase() === 'sources' ? '起点' : '终点';
    return `存在连线指向了不存在的${side}步骤，请检查连线两端`;
  }

  const selfLoop = /edge\s+"[^"]*"\s+loops\s+"([^"]+)"\s+onto itself/i.exec(segment);
  if (selfLoop !== null) {
    return `存在连线把步骤「${labelFor(selfLoop[1] ?? '', labels)}」连回了它自己，请改为设置循环条件的回环或调整连线`;
  }

  const duplicateNode = /node id\s+"([^"]+)"\s+is declared more than once/i.exec(segment);
  if (duplicateNode !== null) {
    return `检测到重复的步骤定义（${labelFor(duplicateNode[1] ?? '', labels)}），请合并或删除多余项`;
  }

  if (/edge id\s+"[^"]*"\s+is declared more than once/i.test(segment)) {
    return '检测到重复的连线定义，请删除多余连线';
  }

  const nodeAlreadyExists = /node\s+"([^"]+)"\s+already exists/i.exec(segment);
  if (nodeAlreadyExists !== null) {
    return `步骤「${labelFor(nodeAlreadyExists[1] ?? '', labels)}」重复出现，请删除重复项`;
  }

  if (/edge\s+"[^"]*"\s+already exists/i.test(segment)) {
    return '检测到重复的连线，请勿重复连接';
  }

  const nodeMissing = /node\s+"([^"]+)"\s+does not exist/i.exec(segment);
  if (nodeMissing !== null) {
    return `引用的步骤「${labelFor(nodeMissing[1] ?? '', labels)}」不存在，请检查连线两端`;
  }

  const stepNotArtifact = /node\s+"([^"]+)"\s+is a step,\s*not an artifact/i.exec(segment);
  if (stepNotArtifact !== null) {
    return `步骤「${labelFor(stepNotArtifact[1] ?? '', labels)}」是执行步骤，不能当作产物节点使用`;
  }

  const artifactNotStep = /node\s+"([^"]+)"\s+is an artifact,\s*not a step/i.exec(segment);
  if (artifactNotStep !== null) {
    return `「${labelFor(artifactNotStep[1] ?? '', labels)}」是产物节点，不能当作执行步骤使用`;
  }

  if (/expects a\s+\w+\s+node/i.test(segment)) {
    return '操作的目标步骤类型不匹配，请检查后重试';
  }

  if (/edges must run between an artifact and a step/i.test(segment)) {
    return '连线必须连接在「产物」与「步骤」之间，请调整连接对象';
  }

  if (/edge\s+"[^"]*"\s+declares direction\s+"[^"]*"\s+but runs/i.test(segment)) {
    return '连线的方向与两端节点类型不匹配，请检查连线方向';
  }

  const slotDuplicate = /step\s+"([^"]+)"\s+declares\s+(input|output)\s+slot\s+"[^"]*"\s+more than once/i.exec(
    segment,
  );
  if (slotDuplicate !== null) {
    return `步骤「${labelFor(slotDuplicate[1] ?? '', labels)}」重复声明了同名的${portWord(slotDuplicate[2] ?? 'output')}端口`;
  }

  const slotInvalid = /step\s+"([^"]+)"\s+declares\s+(input|output)\s+slot\s+"[^"]*"/i.exec(segment);
  if (slotInvalid !== null && /single path-safe segment/i.test(segment)) {
    return `步骤「${labelFor(slotInvalid[1] ?? '', labels)}」的${portWord(slotInvalid[2] ?? 'output')}端口名称不合法，请使用不含路径分隔符的简短名称`;
  }

  const lightMissing = /light step\s+"([^"]+)"\s+has no lightSpec/i.exec(segment);
  if (lightMissing !== null) {
    return `步骤「${labelFor(lightMissing[1] ?? '', labels)}」缺少可执行的指令，请补充步骤说明`;
  }

  const skillMissing = /step\s+"([^"]+)"\s+has (?:kind\s+"skill"\s+but no skillRef|no (?:public )?skill)/i.exec(
    segment,
  );
  if (skillMissing !== null) {
    return `步骤「${labelFor(skillMissing[1] ?? '', labels)}」尚未绑定可用技能`;
  }

  const noOutput = /step\s+"([^"]+)"\s+declares no output port/i.exec(segment);
  if (noOutput !== null) {
    return `步骤「${labelFor(noOutput[1] ?? '', labels)}」没有声明任何输出端口，无法产出结果`;
  }

  const badBudget = /step\s+"([^"]+)"\s+has an invalid budget/i.exec(segment);
  if (badBudget !== null) {
    return `步骤「${labelFor(badBudget[1] ?? '', labels)}」的执行预算配置无效`;
  }

  if (/loop edge\s+"[^"]*"\s+has maxIterations\s+\d+;\s*must be >= 1/i.test(segment)) {
    return '循环连线的最大轮数至少为 1，请调整后再试';
  }

  if (/edge\s+"[^"]*"\s+does not exist/i.test(segment)) {
    return '要修改的连线不存在，请刷新后重试';
  }

  if (/upstream is tagged\s+"[^"]*"\s+but this port expects\s+"[^"]*"/i.test(segment)) {
    return '上游产物的数据类型约定与本端口要求不一致，请调整字段或类型';
  }

  // Chinese messages (some already translated by the core validator) still embed raw ids.
  if (/[\u4e00-\u9fff]/u.test(segment)) {
    let text = substituteKnownIds(segment, labels);
    // The 3A account-ambiguity reason is written for the model ("请让用户明确选择其中一个");
    // the operator reading the recovery card is the user, so address them directly.
    text = text.replace('请让用户明确选择其中一个', '请从下列账号中明确选择一个');
    // Any still-quoted ascii id we couldn't map becomes a neutral word, never a raw id.
    text = text.replace(/"([A-Za-z0-9_.:-]{2,})"/g, '「相关步骤」');
    const labelValues = new Set(labels.values());
    text = text.replace(
      /「([A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+)」/g,
      (match, inner: string) => (labelValues.has(inner) ? match : '「相关步骤」'),
    );
    if (ENGLISH_ERROR_WORDS.test(text)) return FALLBACK;
    return text;
  }

  return FALLBACK;
}

/**
 * Humanize a whole reason string (possibly several validator issues joined by `；` / newlines).
 */
export function humanizeValidationReason(
  reason: string,
  nodeLabelById: NodeLabelMap = new Map(),
): string {
  const trimmed = reason.trim();
  if (trimmed === '') return '';
  const segments = trimmed
    .split(/[；\n]+/u)
    .map((segment) => humanizeSegment(segment, nodeLabelById))
    .filter((segment) => segment.trim() !== '');
  if (segments.length === 0) return FALLBACK;
  return [...new Set(segments)].join('；');
}
