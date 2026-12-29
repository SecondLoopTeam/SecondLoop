import { describe, expect, it } from 'vitest';
import { guessMimeType } from '../src/sandbox-shared.js';

describe('guessMimeType (Issue #176)', () => {
  it('maps .pdf and .zip extensions to their real MIME types', () => {
    expect(guessMimeType('report.pdf')).toBe('application/pdf');
    expect(guessMimeType('REPORT.PDF')).toBe('application/pdf');
    expect(guessMimeType('bundle.zip')).toBe('application/zip');
    expect(guessMimeType('note.md')).toBe('text/markdown');
  });
});
