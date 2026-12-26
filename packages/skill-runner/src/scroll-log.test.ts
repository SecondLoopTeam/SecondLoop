import { describe, expect, it } from 'vitest';
import { formatScrollLog } from './harness.js';

/**
 * The persistent `[scroll]` line is written to the run's container.log. It must never carry a
 * raw page id/class, an email, or a newline, and for a multi-step (`bottom`) scroll it must
 * record every measured step rather than only a summary or "auto".
 */
describe('formatScrollLog', () => {
  it('records each maxScrolls step with measured before/after/delta', () => {
    const line = formatScrollLog(
      { direction: 'bottom', maxScrolls: 3 },
      {
        status: 'ok',
        target: { label: 'div', ordinal: 31 },
        before: 0,
        after: 600,
        delta: 600,
        remaining: 400,
        moved: true,
        atTop: false,
        atBottom: false,
        steps: [
          { index: 0, before: 0, after: 300, delta: 300, amount: 300, remaining: 700, atTop: false, atBottom: false, reason: 'moved' },
          { index: 1, before: 300, after: 600, delta: 300 },
        ],
      },
    );
    expect(line).toContain('maxScrolls=3');
    expect(line).toContain('ordinal=31');
    expect(line).toContain('step[0] amount=300 remaining=700 atTop=false atBottom=false reason=moved');
    expect(line).toContain('steps=0:0->300(+300);1:300->600(+300)');
    expect(line).toContain('delta=600');
  });

  it('drops a leaked raw id/class/email/newline target to an anonymous token', () => {
    const line = formatScrollLog(
      { direction: 'down' },
      { status: 'ok', target: { label: 'div#comments.pane admin@example.com\n' }, moved: false },
    );
    expect(line).toContain('target=unknown');
    expect(line).not.toContain('comments');
    expect(line).not.toContain('@');
    expect(line).not.toContain('\n');
  });

  it('records the desensitised reason code for a zero/stopped scroll', () => {
    const line = formatScrollLog(
      { direction: 'bottom', maxScrolls: 2 },
      { status: 'not_scrollable', reason: 'target_detached', target: { label: 'div' }, moved: false, steps: [{ index: 0, before: 0, after: 120, delta: 120 }] },
    );
    expect(line).toContain('reason=target_detached');
    expect(line).toContain('steps=0:0->120(+120)');
  });

  it('keeps an anonymous tag / nested label and single-lines it', () => {
    expect(formatScrollLog({ direction: 'down' }, { status: 'ok', target: { label: 'div（嵌套）' } })).toContain(
      'target=div（嵌套）',
    );
  });
});
