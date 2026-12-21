import type { StoragePort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { toArrayBuffer, uniqueId } from './support.js';

export function describeStoragePortContract(
  name: string,
  factory: () => StoragePort | Promise<StoragePort>,
): void {
  describe(`StoragePort contract (${name})`, () => {
    it('putObject returns a storageUri that resolves to a usable download URL', async () => {
      const storage = await factory();
      const key = `${uniqueId('objects')}/hello.txt`;

      const storageUri = await storage.putObject(key, toArrayBuffer('hello adapter'), 'text/plain');
      expect(typeof storageUri).toBe('string');
      expect(storageUri.length).toBeGreaterThan(0);

      const downloadUrl = await storage.getDownloadUrl(key);
      expect(typeof downloadUrl).toBe('string');
      expect(() => new URL(downloadUrl)).not.toThrow();
    });

    it('putObject accepts a ReadableStream body', async () => {
      const storage = await factory();
      const key = `${uniqueId('objects')}/stream.txt`;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('streamed body'));
          controller.close();
        },
      });

      await expect(storage.putObject(key, stream, 'text/plain')).resolves.toEqual(expect.any(String));
      await expect(storage.getDownloadUrl(key)).resolves.toEqual(expect.any(String));
    });

    it('getDownloadUrl fails after deleteObject', async () => {
      const storage = await factory();
      const key = `${uniqueId('objects')}/to-delete.txt`;
      await storage.putObject(key, toArrayBuffer('bye'), 'text/plain');

      await storage.deleteObject(key);

      await expect(storage.getDownloadUrl(key)).rejects.toThrow();
    });

    it('getDownloadUrl fails for a key that was never written', async () => {
      const storage = await factory();
      await expect(storage.getDownloadUrl(`${uniqueId('objects')}/missing.txt`)).rejects.toThrow();
    });

    it('createUploadTarget returns an uploadUrl and a storageUri in the same key space as putObject', async () => {
      const storage = await factory();
      const key = `${uniqueId('uploads')}/target.bin`;

      const target = await storage.createUploadTarget({
        key,
        maxBytes: 1024 * 1024,
        allowedMimeTypes: ['application/octet-stream'],
        expiresInSec: 300,
      });

      expect(() => new URL(target.uploadUrl)).not.toThrow();
      expect(typeof target.storageUri).toBe('string');
      expect(target.storageUri.length).toBeGreaterThan(0);

      // The upload target and the direct write path must agree on where bytes live:
      // a caller that uploads via the signed URL must be able to read via getDownloadUrl(key).
      const directUri = await storage.putObject(key, toArrayBuffer('direct'), 'application/octet-stream');
      expect(directUri).toBe(target.storageUri);
      await expect(storage.getDownloadUrl(key)).resolves.toEqual(expect.any(String));
    });

    it('putObject overwrites the same key in place', async () => {
      const storage = await factory();
      const key = `${uniqueId('objects')}/overwrite.txt`;

      const firstUri = await storage.putObject(key, toArrayBuffer('one'), 'text/plain');
      const secondUri = await storage.putObject(key, toArrayBuffer('two'), 'text/plain');

      expect(secondUri).toBe(firstUri);
    });

    it('deleteObject is idempotent for an already-absent key', async () => {
      const storage = await factory();
      const key = `${uniqueId('objects')}/never-there.txt`;
      await expect(storage.deleteObject(key)).resolves.toBeUndefined();
      await expect(storage.deleteObject(key)).resolves.toBeUndefined();
    });

    it('readObject returns the bytes that were written', async () => {
      const storage = await factory();
      const key = `${uniqueId('read')}/payload.txt`;
      await storage.putObject(key, toArrayBuffer('contents'), 'text/plain');
      const bytes = await storage.readObject(key);
      expect(new TextDecoder().decode(bytes)).toBe('contents');
    });

    it('listObjects returns the objects (with sizes) under a prefix', async () => {
      const storage = await factory();
      const prefix = uniqueId('list');
      await storage.putObject(`${prefix}/a.txt`, toArrayBuffer('aaaa'), 'text/plain');
      await storage.putObject(`${prefix}/b.txt`, toArrayBuffer('bb'), 'text/plain');
      // A sibling with a longer name must not leak into this prefix.
      await storage.putObject(`${prefix}-sibling/c.txt`, toArrayBuffer('c'), 'text/plain');

      const objects = await storage.listObjects(`${prefix}/`);
      const byKey = new Map(objects.map((object) => [object.key, object.size]));
      expect(byKey.get(`${prefix}/a.txt`)).toBe(4);
      expect(byKey.get(`${prefix}/b.txt`)).toBe(2);
      expect(objects.every((object) => object.key.startsWith(`${prefix}/`))).toBe(true);
      expect(byKey.has(`${prefix}-sibling/c.txt`)).toBe(false);
    });

    it('listObjects returns an empty list for a prefix nothing was written under', async () => {
      const storage = await factory();
      await expect(storage.listObjects(`${uniqueId('empty')}/`)).resolves.toEqual([]);
    });

    it('deleteObjects removes explicit keys and returns the number removed', async () => {
      const storage = await factory();
      const prefix = uniqueId('delkeys');
      const first = `${prefix}/one.txt`;
      const second = `${prefix}/two.txt`;
      await storage.putObject(first, toArrayBuffer('one'), 'text/plain');
      await storage.putObject(second, toArrayBuffer('two'), 'text/plain');

      const removed = await storage.deleteObjects({
        keys: [first, second, `${prefix}/absent.txt`],
      });
      expect(removed).toBe(2);
      await expect(storage.getDownloadUrl(first)).rejects.toThrow();
      await expect(storage.listObjects(`${prefix}/`)).resolves.toEqual([]);
    });

    it('deleteObjects by prefix removes every object beneath it and returns the count', async () => {
      const storage = await factory();
      const prefix = uniqueId('delprefix');
      await storage.putObject(`${prefix}/a.txt`, toArrayBuffer('a'), 'text/plain');
      await storage.putObject(`${prefix}/nested/b.txt`, toArrayBuffer('b'), 'text/plain');
      // A sibling sharing the string prefix must survive a scoped delete.
      const survivor = `${prefix}-keep/c.txt`;
      await storage.putObject(survivor, toArrayBuffer('c'), 'text/plain');

      const removed = await storage.deleteObjects({ prefix: `${prefix}/` });
      expect(removed).toBe(2);
      await expect(storage.listObjects(`${prefix}/`)).resolves.toEqual([]);
      await expect(storage.getDownloadUrl(survivor)).resolves.toEqual(expect.any(String));
    });
  });
}
