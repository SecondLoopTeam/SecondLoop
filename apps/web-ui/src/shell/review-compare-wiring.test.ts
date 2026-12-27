import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** 源码级接线锁（本包无 DOM 测试库时的既定模式）。 */
function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

const app = source('../App.tsx');
const textModal = source('./TextReviewModal.tsx');
const jsonModal = source('./JsonReviewModal.tsx');
const reviewModal = source('./ReviewModal.tsx');
const footer = source('./ReviewModalFooter.tsx');
const imageModal = source('./ImageReviewModal.tsx');
const mediaModal = source('./MediaReviewModal.tsx');
const fileModal = source('./FileReviewModal.tsx');

describe('P0-4 仅在对比页签计算差异', () => {
  it('文本对比用 useMemo 并以 tab==compare 与有效基线为门', () => {
    expect(textModal).toContain('useMemo(');
    // 对比只在激活 compare 页签且有有效基线时计算；无基线不算差异。
    expect(textModal).toContain("tab === 'compare' && hasBaseline && typeof aiText === 'string'");
  });

  it('JSON 对比用 useMemo 并提前在非对比页签返回 null', () => {
    expect(jsonModal).toContain('useMemo(');
    expect(jsonModal).toContain("if (tab !== 'compare') return null;");
  });
});

describe('P1-9 跨包导入走 @secondloop/ui-canvas', () => {
  it('三个文件都不再走 packages/ui-canvas 相对路径', () => {
    for (const file of [textModal, jsonModal]) {
      expect(file).not.toContain('../../../../packages/ui-canvas/src/ArtifactDiffView.js');
      expect(file).toContain("from '@secondloop/ui-canvas'");
    }
    const diff = source('../lib/textDiff.ts');
    expect(diff).not.toContain('../../../../packages/ui-canvas/src/ArtifactDiffView.js');
    expect(diff).toContain("from '@secondloop/ui-canvas'");
  });
});

describe('P1-6 openReview 与 aiOriginal 统一拉取', () => {
  it('App 用依赖 reviewNodeId / aiOriginalArtifactId / activeRunId 的 useEffect 拉取', () => {
    expect(app).toContain('reviewAiOriginalArtifactId');
    expect(app).toContain('reviewOrigin === \'run\'');
    expect(app).toContain('const reviewHasAiOriginal = reviewAiOriginalArtifactId !== undefined;');
    // cancelled 守卫存在。
    expect(app).toContain('let cancelled = false;');
    expect(app).toContain('cancelled = true;');
  });

  it('openReview 不再把 aiOriginal 清空为 null', () => {
    const body = app.slice(
      app.indexOf('const openReview = useCallback('),
      app.indexOf('const handleCopyArtifactText = useCallback('),
    );
    expect(body.length).toBeGreaterThan(0);
    expect(body).not.toContain('setAiOriginal(null)');
    expect(body).not.toContain('setAiOriginalLoading');
  });

  it('普通 AI 产出以当前 preview 作为基线', () => {
    expect(app).toContain('reviewPreviewText');
    expect(app).toContain('reviewPreviewJson');
  });
});

describe('P1-7 对比/恢复以 hasAiOriginal 为守卫', () => {
  it('App 计算并向弹窗与抽屉传 hasAiOriginal', () => {
    expect(app).toContain('hasAiOriginal={reviewHasAiOriginal}');
    expect(app).toContain('hasAiOriginal={selectedHasAiOriginal}');
  });

  it('文本 / JSON 弹窗与底部栏以 hasAiOriginal 守卫恢复按钮', () => {
    expect(textModal).toContain('props.hasAiOriginal === true');
    expect(jsonModal).toContain('props.hasAiOriginal === true');
    // 未传即不显示「恢复」：只认显式 true（P1-2）。
    expect(footer).toContain('props.hasAiOriginal === true');
    expect(footer).not.toContain('props.hasAiOriginal !== false');
    expect(reviewModal).toContain('hasAiOriginal={props.hasAiOriginal === true}');
  });
});

describe('P1-2 非文本审校弹窗接入 hasAiOriginal 守卫', () => {
  it('ReviewModal 向图片/音视频/文件三类弹窗统一透传 hasAiOriginal', () => {
    // 三个分支各一处，共加上 text/json 共 5 处。
    const forwarded = reviewModal.split('hasAiOriginal={props.hasAiOriginal === true}').length - 1;
    expect(forwarded).toBe(5);
  });

  it('三类非文本弹窗的 Props 都有 hasAiOriginal 且向底部栏透传', () => {
    for (const modal of [imageModal, mediaModal, fileModal]) {
      expect(modal).toContain('hasAiOriginal?: boolean;');
      expect(modal).toContain('hasAiOriginal={props.hasAiOriginal === true}');
    }
  });

  it('图片弹窗侧栏「恢复 AI 原图」以 hasAiOriginal 与 manual 双守卫', () => {
    expect(imageModal).toContain('props.hasAiOriginal === true && props.manual');
  });
});

describe('P1-8 接力/重试健壮性', () => {
  it('handleRelayStep 失败时 rethrow 而不是吞掉', () => {
    const body = app.slice(
      app.indexOf('const handleRelayStep = useCallback('),
      app.indexOf('const handleDownloadZip = useCallback('),
    );
    expect(body).toContain('throw cause;');
    expect(body).toContain('reportError(cause);');
  });

  it('useRelay 用 inFlightRef 防重入', () => {
    const relay = source('../lib/useRelay.ts');
    expect(relay).toContain('inFlightRef');
    expect(relay).toContain('if (inFlightRef.current) return false;');
  });

  it('FailureRelayPanel 拆分 targetId 重置与草稿清空两个 effect（P1-1）', () => {
    const panel = source('./FailureRelayPanel.tsx');
    // 仅 step.id 的 effect 负责把 targetId 设回首项；草稿清空按 target.id/media 走，且不碰 targetId。
    expect(panel).toContain('}, [step.id]);');
    expect(panel).toContain('}, [step.id, target?.id, media]);');
    expect(panel).not.toContain('}, [step.id, media]);');
    // 失败时不清空：仅在 ok 为真时清空。
    expect(panel).toContain('if (ok) {');
  });
});

describe('P1-11 复制反馈', () => {
  it('复制回退 summary 并提示已复制、捕获剪贴板拒绝', () => {
    expect(app).toContain('artifact?.summary');
    expect(app).toContain("setToast('已复制文案')");
    expect(app).toContain('.catch(() => {})');
  });
});

describe('P1-3 / P2-3 分支对比采纳/替换接线与 Escape', () => {
  it('采纳放行仅待拍板态出现，并向审批节点提交 branch_select', () => {
    expect(app).toContain('branchCompareApprovalNodeId');
    expect(app).toContain("awaitingApproval !== undefined");
    // onSelect 仅为存在审批节点时传入（条件展开）。
    expect(app).toContain('branchCompareApprovalNodeId === undefined');
    expect(app).toContain(
      "handleCardDecision(branchCompareApprovalNodeId, 'branch_select'",
    );
    expect(app).toContain('selectedBranchNodeId: candidate.nodeId');
  });

  it('替换本地图改为选本地文件，不再 fetch 候选图覆盖', () => {
    expect(app).toContain('branchReplaceInputRef');
    expect(app).toContain('accept="image/*"');
    expect(app).toContain('branchReplaceInputRef.current?.click()');
    expect(app).toContain('handleReplaceArtifact(nodeId, file)');
    // 旧的 fetch(url) 覆盖 currentId 的逻辑已移除。
    expect(app).not.toContain('handleReplaceArtifact(targetId, file)');
  });

  it('P2-3：Escape 只有 BranchCompareModal 内部一份，App 不再重复监听', () => {
    expect(app).not.toContain("event.key === 'Escape'");
    const modal = source('../../../../packages/ui-canvas/src/BranchCompareModal.tsx');
    expect(modal).toContain("event.key === 'Escape'");
  });
});

describe('P2-3 加载态不闪现对比页签', () => {
  it('文本 / JSON 弹窗的 hasBaseline 排除 aiOriginalLoading', () => {
    expect(textModal).toContain('props.aiOriginalLoading !== true');
    expect(jsonModal).toContain('props.aiOriginalLoading !== true');
  });
});
