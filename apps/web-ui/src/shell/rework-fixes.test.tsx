import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { JsonReviewModal } from './JsonReviewModal.js';
import { TopBar } from './TopBar.js';

/** Source-level wiring locks for the R1 rework fixes (repo's established pattern). */
function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const drawer = source('./NodeDetailDrawer.tsx');
const textModal = source('./TextReviewModal.tsx');
const jsonModal = source('./JsonReviewModal.tsx');
const footer = source('./ReviewModalFooter.tsx');
const login = source('./BrowserLoginDrawer.tsx');
const live = source('./BrowserLiveViewModal.tsx');
const liveScope = source('./modal-escape-scope.ts');
const app = source('../App.tsx');
const stepCard = source('../../../../packages/ui-canvas/src/StepCard.tsx');

describe('P0 preview loop guard', () => {
  it('guards the drawer preview fetch per run + artifact', () => {
    expect(drawer).toContain('const requestedPreview = useRef<string | null>(null);');
    expect(drawer).toContain('if (requestedPreview.current === key) return;');
    expect(drawer).toContain('requestedPreview.current = key;');
  });
});

describe('F-03 / UX P1-3 browser login wait only follows a backend deadline', () => {
  it('never fabricates a 300s countdown and checks unmount after start', () => {
    // Issue #30: human login waits indefinitely; only an explicit backend deadline renders
    // a countdown (and the timeout overlay). waitTimeoutSec is legacy and ignored.
    expect(login).not.toContain('?? 300');
    expect(login).not.toContain('renewedDeadline');
    expect(login).toContain('props.deadlineAt === undefined');
    expect(live).toContain("typeof props.deadlineAt === 'string'");
    // The reconnect Path B fallback checks unmountedRef after starting a fresh session.
    const reconnect = login.slice(login.indexOf('const reconnect = useCallback'));
    expect(reconnect).toContain('unmountedRef.current');
    expect(reconnect).toContain('releaseBrowserSession(opened.sessionId)');
  });

  it('puts the abort confirmation in the LIFO Escape scope', () => {
    expect(liveScope).toContain('LOGIN_CONFIRM_ESCAPE_SCOPE');
    expect(login).toContain('pushEscapeScope(LOGIN_CONFIRM_ESCAPE_SCOPE)');
    expect(login).toContain('isTopEscapeScope(LOGIN_CONFIRM_ESCAPE_SCOPE)');
    expect(login).toContain('setConfirmAbort(false)');
  });
});

describe('F-13 / UX P2-2 live view hardening', () => {
  it('checks message origin and uses semantic token + tighter max height', () => {
    expect(live).toContain('event.origin !== window.location.origin');
    expect(live).not.toContain('#0b0f14');
    expect(live).toContain('bg-live-view-bg');
    expect(live).toContain('max-h-[calc(100vh-230px)]');
    expect(live).toContain('max-w-[calc((100vh-230px)*1.6)]');
  });
});

describe('F-07 / F-09 drawer fixes', () => {
  it('downloads text-like artifacts via the signed preview URL fallback', () => {
    expect(drawer).toContain('download=1&name=');
    expect(drawer).toContain('preview?.text');
    expect(drawer).toContain('openSafeUrl(downloadUrl)');
  });

  it('uses the core browser predicate and resets drafts on skill change', () => {
    expect(drawer).toContain('skillDeclaresBrowserTools(props.skill?.allowedTools ?? [])');
    expect(drawer).not.toContain('/browser|navigate|goto|click|extract/i');
    expect(drawer).toContain('schemaKey');
    expect(drawer).toContain('setDrafts(initialDrafts())');
  });

  it('syncs external changes for label / prompt / entry text', () => {
    expect(drawer).toContain('setName(node.label)');
    expect(drawer).toContain("setPrompt(node.lightSpec?.prompt ?? '')");
    expect(drawer).toContain('setText(storedText)');
  });

  it('registers the big editor in the Escape scope and uses a semantic overlay', () => {
    expect(liveScope).toContain('ENTRY_BIG_EDITOR_ESCAPE_SCOPE');
    expect(drawer).toContain('ENTRY_BIG_EDITOR_ESCAPE_SCOPE');
    expect(drawer).not.toContain('bg-black/40');
    expect(drawer).toContain('bg-scrim/35');
  });

  it('adds browserLogin to the step card internals dependency array', () => {
    const effect = stepCard.slice(stepCard.indexOf('updateNodeInternals(id);'));
    expect(effect).toContain('browserLogin');
  });
});

describe('F-10 review modal consistency', () => {
  it('auto-closes after approve / save / reject across the modals', () => {
    expect(textModal).toContain('props.onReject(instruction);');
    expect(jsonModal).toContain('props.onReject(instruction);');
  });

  it('distinguishes local draft reset from deleting a manual version', () => {
    expect(textModal).toContain('if (props.manual)');
    expect(textModal).toContain('setDraft(props.text)');
    expect(jsonModal).toContain('if (props.manual)');
    expect(jsonModal).toContain('setDraft(props.text);');
  });

  it('disables save and approve while JSON is malformed', () => {
    expect(jsonModal).toContain('invalid={!parsed.ok}');
    expect(footer).toContain('props.invalid === true');
    const markup = renderToStaticMarkup(
      <JsonReviewModal
        label="结构化"
        text="{bad"
        manual={false}
        waitingApproval
        upstream={[]}
        sharedSettings={[]}
        onChange={() => undefined}
        onApprove={() => undefined}
        onReject={() => undefined}
        onSaveOnly={() => undefined}
        onRestore={() => undefined}
        onClose={() => undefined}
        busy={false}
      />,
    );
    const approve = markup.slice(markup.indexOf('采纳放行') - 400, markup.indexOf('采纳放行'));
    expect(approve).toContain('disabled=""');
    expect(markup).toContain('JSON 语法错误');
  });

  it('shares the reference sidebar between text and JSON modals', () => {
    expect(textModal).toContain('ReviewReferenceSidebar');
    expect(jsonModal).toContain('ReviewReferenceSidebar');
  });
});

describe('F-08 uploads check response.ok', () => {
  it('routes every direct PUT through uploadStorageBytes and rejects failures', () => {
    expect(app).toContain('async function uploadStorageBytes(');
    expect(app).toContain('if (response.ok) return;');
    expect(app).toContain("response.status === 413");
    expect(app).toContain("response.status === 415");
    expect(app).toContain("response.status === 403");
    expect(app).not.toContain("method: 'PUT',\n          headers: { 'content-type'");
  });
});

describe('F-13 TopBar hides zero-count pending pill', () => {
  it('renders no empty gray dot when nothing is pending', () => {
    const markup = renderToStaticMarkup(
      <TopBar
        workflowName="工作流"
        runLabel="未运行"
        runTone="idle"
        warnings={0}
        errors={0}
        pendingApprovals={0}
        pendingLogins={0}
        deliverableCount={0}
        canRun
        isRunning={false}
        isDark={false}
        onOpenWorkflowMenu={() => undefined}
        onOpenRunMenu={() => undefined}
        onRun={() => undefined}
        onStop={() => undefined}
        onFocusApprovals={() => undefined}
        onTidy={() => undefined}
        onUndo={() => undefined}
        onRedo={() => undefined}
        canUndo={false}
        canRedo={false}
        onOpenDeliverables={() => undefined}
        onToggleTheme={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    expect(markup).not.toContain('待拍板');
    expect(markup).not.toContain('待登录');
  });

  it('exposes the full workflow name as a title for hover when the bar truncates it', () => {
    const markup = renderToStaticMarkup(
      <TopBar
        workflowName="给定一个抖音用户 id，打开他的主页，抓取最新 20 个视频的点赞数"
        runLabel="未运行"
        runTone="idle"
        warnings={0}
        errors={0}
        pendingApprovals={0}
        pendingLogins={0}
        deliverableCount={0}
        canRun
        isRunning={false}
        isDark={false}
        onOpenWorkflowMenu={() => undefined}
        onOpenRunMenu={() => undefined}
        onRun={() => undefined}
        onStop={() => undefined}
        onFocusApprovals={() => undefined}
        onTidy={() => undefined}
        onUndo={() => undefined}
        onRedo={() => undefined}
        canUndo={false}
        canRedo={false}
        onOpenDeliverables={() => undefined}
        onToggleTheme={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    expect(markup).toContain('title="给定一个抖音用户 id，打开他的主页，抓取最新 20 个视频的点赞数"');
  });
});
