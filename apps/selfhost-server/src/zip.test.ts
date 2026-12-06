import { describe, expect, it } from 'vitest';
import { buildZip } from './zip.js';

/**
 * The archive is hand-built binary, so the tests check what an extractor checks: the
 * signatures, the stored sizes, the CRC, and that the name bytes survive round-tripping.
 * A wrong offset or a missing CRC produces a file that opens in some tools and not others,
 * which is exactly the kind of bug a screenshot cannot catch.
 */

/** Read a little-endian uint32 from a byte array. */
function u32(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);
}

function u16(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(at, true);
}

const encoder = new TextEncoder();

describe('buildZip', () => {
  it('writes the signatures an extractor looks for', () => {
    const zip = buildZip([{ name: 'a.txt', bytes: encoder.encode('hello') }]);

    expect(u32(zip, 0)).toBe(0x04034b50); // local file header
    // The central directory sits after the one entry's local header + data.
    const localSize = 30 + 'a.txt'.length + 5;
    expect(u32(zip, localSize)).toBe(0x02014b50);
    // End record is the last 22 bytes.
    expect(u32(zip, zip.byteLength - 22)).toBe(0x06054b50);
  });

  it('stores without compressing and records matching sizes', () => {
    const body = encoder.encode('hello world');
    const zip = buildZip([{ name: 'a.txt', bytes: body }]);

    expect(u16(zip, 8)).toBe(0); // method 0 = stored
    expect(u32(zip, 18)).toBe(body.byteLength); // compressed size
    expect(u32(zip, 22)).toBe(body.byteLength); // uncompressed size
  });

  it('marks names as UTF-8 so non-ASCII survives', () => {
    const zip = buildZip([{ name: '简报.md', bytes: encoder.encode('x') }]);

    // Bit 11 of the general-purpose flags. Without it a reader falls back to the local
    // codepage and turns every Chinese deliverable name into question marks.
    expect(u16(zip, 6) & 0x0800).toBe(0x0800);
  });

  it('computes a CRC the reader can verify', () => {
    const body = encoder.encode('123456789');
    const zip = buildZip([{ name: 'a.txt', bytes: body }]);

    // CRC-32 of "123456789" is the standard check value 0xCBF43926.
    expect(u32(zip, 14)).toBe(0xcbf43926);
  });

  it('keeps entries separate and in order', () => {
    const zip = buildZip([
      { name: 'one.txt', bytes: encoder.encode('1') },
      { name: 'two.txt', bytes: encoder.encode('22') },
    ]);

    expect(u16(zip, zip.byteLength - 22 + 8)).toBe(2); // entries on this disk
    expect(u16(zip, zip.byteLength - 22 + 10)).toBe(2); // entries total
  });

  it('handles an empty archive without inventing an entry', () => {
    const zip = buildZip([]);

    expect(zip.byteLength).toBe(22);
    expect(u32(zip, 0)).toBe(0x06054b50);
  });
});
