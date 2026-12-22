/**
 * Native Shadowsocks AEAD egress client (Issue #57 M3b-1).
 *
 * Supports `aes-256-gcm` and `chacha20-ietf-poly1305`. The wire format is standard SIP004:
 *
 *   salt(32B) ‖ chunk ‖ chunk ‖ …
 *   chunk     = AEAD(2-byte big-endian payload length) ‖ AEAD(payload)
 *
 * Each AEAD block appends a 16-byte tag and advances the 12-byte little-endian nonce counter;
 * payloads are split at `MAX_CHUNK_LEN` (0x3FFF) so one frame's length always fits the 2-byte
 * authenticated length field. `subkey = HKDF-SHA1(masterKey, salt, "ss-subkey")`. The master
 * key is `EVP_BytesToKey(MD5)` over the passphrase. The first chunk's plaintext is a
 * SOCKS5-style target address (`ATYP + ADDR + PORT`).
 *
 * Because the tunnel encrypts *every* byte, the connected stream is a {@link Duplex} that seals
 * writes and opens reads, exposed as the `net.Socket` the relay pipes. `remoteDns` follows the
 * node's `extra.dns`: by default the domain is sent (`ATYP=3`, class R); when `extra.dns` is
 * `'local'` the control plane resolves and SSRF-checks the host first, sends an IPv4 address, and
 * reports the checked `resolvedIps` for the relay's re-check (class L).
 */
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';
import net from 'node:net';
import {
  EgressClientError,
  destroyQuietly,
  encodeSocksAddress,
  openTcpSocket,
  toClientError,
  type EgressClientConfig,
  type EgressClientOptions,
  type EgressClientResult,
  type EgressClientTarget,
} from './egress-client-http.js';

const SS_INFO = Buffer.from('ss-subkey', 'utf8');
const TAG_LEN = 16;
const NONCE_LEN = 12;

/** SIP004 maximum plaintext length per AEAD payload chunk (2-byte length field ceiling). */
export const MAX_CHUNK_LEN = 0x3fff;
/** Upper bound on undrained decrypted bytes, so a hostile server cannot balloon memory. */
export const MAX_DEC_BUFFER_BYTES = 1024 * 1024;

/** True when the next chunk would push the decrypted buffer past its safety cap. */
export function isDecBufferOverLimit(currentBytes: number, incomingBytes: number): boolean {
  return currentBytes + incomingBytes > MAX_DEC_BUFFER_BYTES;
}

/** Key length + Node cipher name for a Shadowsocks AEAD cipher, or `null` when unsupported. */
function aeadParams(cipherName: string): { keyLen: number; nodeCipher: string } | null {
  switch (cipherName) {
    case 'aes-256-gcm':
      return { keyLen: 32, nodeCipher: 'aes-256-gcm' };
    case 'chacha20-ietf-poly1305':
      return { keyLen: 32, nodeCipher: 'chacha20-poly1305' };
    default:
      return null;
  }
}

/** Shadowsocks master-key derivation (EVP_BytesToKey with MD5), unchanged from legacy SS. */
export function evpBytesToKey(password: string, keyLen: number): Buffer {
  const pass = Buffer.from(password, 'utf8');
  const parts: Buffer[] = [];
  let prev = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, pass])).digest();
    parts.push(prev);
    total += prev.length;
  }
  return Buffer.concat(parts).subarray(0, keyLen);
}

function deriveSubkey(masterKey: Buffer, salt: Buffer, keyLen: number): Buffer {
  return Buffer.from(crypto.hkdfSync('sha1', masterKey, salt, SS_INFO, keyLen));
}

function incrementNonce(nonce: Buffer): void {
  for (let i = 0; i < nonce.length; i += 1) {
    nonce[i] = ((nonce[i] ?? 0) + 1) & 0xff;
    if (nonce[i] !== 0) break;
  }
}

function sealChunk(nodeCipher: string, subkey: Buffer, nonce: Buffer, plaintext: Buffer): Buffer {
  const cipher = crypto.createCipheriv(nodeCipher, subkey, nonce) as crypto.Cipheriv & {
    getAuthTag(): Buffer;
  };
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  incrementNonce(nonce);
  return Buffer.concat([body, tag]);
}

function openChunk(nodeCipher: string, subkey: Buffer, nonce: Buffer, sealed: Buffer): Buffer {
  const tag = sealed.subarray(sealed.length - TAG_LEN);
  const body = sealed.subarray(0, sealed.length - TAG_LEN);
  const decipher = crypto.createDecipheriv(nodeCipher, subkey, nonce) as crypto.Decipheriv & {
    setAuthTag(tag: Buffer): void;
  };
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(body), decipher.final()]);
  incrementNonce(nonce);
  return out;
}

/**
 * The bidirectional AEAD tunnel presented as a `net.Socket`.
 *
 * `_write` seals each application chunk; `_read` opens the server's chunks. The salt and the
 * address header are written eagerly in the constructor, so by the time the caller receives the
 * stream the target is already requested.
 */
class ShadowsocksStream extends Duplex {
  private readonly raw: net.Socket;
  private readonly nodeCipher: string;
  private readonly keyLen: number;
  private readonly masterKey: Buffer;
  private readonly encSubkey: Buffer;
  private readonly encNonce = Buffer.alloc(NONCE_LEN);
  private decSubkey: Buffer | null = null;
  private decNonce = Buffer.alloc(NONCE_LEN);
  private decBuffer: Buffer = Buffer.alloc(0);
  private decState: 'length' | 'payload' = 'length';
  private decPayloadLen = 0;
  private rawEnded = false;
  /** True while decryption backpressure has paused the raw socket. */
  private decPaused = false;

  constructor(
    raw: net.Socket,
    cipherName: string,
    params: { keyLen: number; nodeCipher: string },
    masterKey: Buffer,
    firstPayload: Buffer,
  ) {
    super();
    this.raw = raw;
    this.nodeCipher = params.nodeCipher;
    this.keyLen = params.keyLen;
    this.masterKey = masterKey;
    const salt = crypto.randomBytes(this.keyLen);
    this.encSubkey = deriveSubkey(masterKey, salt, this.keyLen);
    raw.on('data', (chunk: Buffer) => this.onEncryptedData(chunk));
    raw.on('end', () => {
      this.rawEnded = true;
      this.drainDecrypted();
      this.finishIfDrained();
    });
    raw.on('error', (error) => this.destroy(error));
    raw.on('close', () => {
      this.push(null);
      this.destroy();
    });
    raw.write(salt);
    this.writeChunk(firstPayload);
  }

  /** Seal and write one application chunk; returns `raw.write`'s backpressure signal. */
  private writeChunk(plaintext: Buffer): boolean {
    if (plaintext.length === 0) return true;
    const frames: Buffer[] = [];
    for (let offset = 0; offset < plaintext.length; offset += MAX_CHUNK_LEN) {
      const slice = plaintext.subarray(offset, offset + MAX_CHUNK_LEN);
      const length = Buffer.alloc(2);
      length.writeUInt16BE(slice.length, 0);
      // SIP004: the length header is itself authenticated, then the payload, nonce++ each time.
      frames.push(sealChunk(this.nodeCipher, this.encSubkey, this.encNonce, length));
      frames.push(sealChunk(this.nodeCipher, this.encSubkey, this.encNonce, slice));
    }
    return this.raw.write(Buffer.concat(frames));
  }

  private onEncryptedData(chunk: Buffer): void {
    if (isDecBufferOverLimit(this.decBuffer.length, chunk.length)) {
      this.destroy(new EgressClientError('proxy_handshake', '加密数据缓冲超出上限'));
      return;
    }
    this.decBuffer = this.decBuffer.length === 0 ? chunk : Buffer.concat([this.decBuffer, chunk]);
    this.drainDecrypted();
  }

  private drainDecrypted(): void {
    for (;;) {
      if (this.decBuffer.length > MAX_DEC_BUFFER_BYTES) {
        this.destroy(new EgressClientError('proxy_handshake', '加密数据缓冲超出上限'));
        return;
      }
      if (this.decSubkey === null) {
        if (this.decBuffer.length < this.keyLen) return;
        const salt = this.decBuffer.subarray(0, this.keyLen);
        this.decBuffer = this.decBuffer.subarray(this.keyLen);
        this.decSubkey = deriveSubkey(this.masterKey, salt, this.keyLen);
      }
      if (this.decState === 'length') {
        if (this.decBuffer.length < 2 + TAG_LEN) return;
        const sealed = this.decBuffer.subarray(0, 2 + TAG_LEN);
        this.decBuffer = this.decBuffer.subarray(2 + TAG_LEN);
        let lengthBuf: Buffer;
        try {
          lengthBuf = openChunk(this.nodeCipher, this.decSubkey, this.decNonce, sealed);
        } catch {
          this.destroy(new EgressClientError('proxy_handshake', '加密数据校验失败'));
          return;
        }
        const len = lengthBuf.length === 2 ? lengthBuf.readUInt16BE(0) : 0;
        if (len < 1 || len > MAX_CHUNK_LEN) {
          this.destroy(new EgressClientError('proxy_handshake', '加密分块长度无效'));
          return;
        }
        this.decPayloadLen = len;
        this.decState = 'payload';
      }
      const total = this.decPayloadLen + TAG_LEN;
      if (this.decBuffer.length < total) return;
      const sealed = this.decBuffer.subarray(0, total);
      this.decBuffer = this.decBuffer.subarray(total);
      let plaintext: Buffer;
      try {
        plaintext = openChunk(this.nodeCipher, this.decSubkey, this.decNonce, sealed);
      } catch {
        this.destroy(new EgressClientError('proxy_handshake', '加密数据校验失败'));
        return;
      }
      this.decState = 'length';
      this.decPayloadLen = 0;
      if (!this.push(plaintext)) {
        this.decPaused = true;
        this.raw.pause();
        return;
      }
    }
  }

  private finishIfDrained(): void {
    if (!this.rawEnded) return;
    if (this.decBuffer.length > 0 || this.decState === 'payload') return;
    this.rawEnded = false;
    this.push(null);
  }

  override _read(): void {
    if (this.decPaused) {
      // The consumer is asking for data, which ends the push-false pause even when the last
      // buffered frame was the one that tripped it (`decBuffer` is then empty). Resume before
      // draining so upcoming raw data can wake the next `_read`.
      this.decPaused = false;
      if (!this.destroyed && this.raw.isPaused()) this.raw.resume();
    }
    if (this.decBuffer.length > 0) this.drainDecrypted();
    this.finishIfDrained();
    if (!this.destroyed && !this.decPaused && this.raw.isPaused()) this.raw.resume();
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    let writable: boolean;
    try {
      writable = this.writeChunk(Buffer.from(chunk));
    } catch (error) {
      callback(error as Error);
      return;
    }
    if (writable) {
      callback();
      return;
    }
    // Respect TCP backpressure: only signal the write complete once the raw socket drains.
    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      this.raw.off('drain', onDrain);
      this.raw.off('close', onClose);
      this.raw.off('error', onClose);
      callback(error instanceof Error ? error : error === undefined ? undefined : new EgressClientError('error', '代理连接已关闭'));
    };
    const onDrain = (): void => settle();
    const onClose = (error?: Error): void => settle(error ?? new EgressClientError('error', '代理连接已关闭'));
    this.raw.once('drain', onDrain);
    this.raw.once('close', onClose);
    this.raw.once('error', onClose);
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.raw.end();
    } catch {
      // already gone
    }
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    destroyQuietly(this.raw);
    callback(error);
  }
}

/** Shadowsocks AEAD tunnel. `remoteDns` follows `extra.dns` (`'local'` => class L, else class R). */
export async function dialThroughSs(
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions = {},
): Promise<EgressClientResult> {
  const cipherName = config.extra?.['cipher'] ?? 'aes-256-gcm';
  const params = aeadParams(cipherName);
  if (params === null) {
    throw new EgressClientError('error', '不支持该 Shadowsocks 加密算法');
  }
  if (config.password === undefined || config.password === '') {
    throw new EgressClientError('auth', 'Shadowsocks 节点缺少密码');
  }
  const masterKey = evpBytesToKey(config.password, params.keyLen);

  let addressHost = target.host;
  let remoteDns = true;
  let resolvedIps: string[] | undefined;
  if (config.extra?.['dns'] === 'local') {
    const resolve = options.resolveAndCheckHost;
    if (resolve === undefined) {
      throw new EgressClientError('dns', '本地解析未配置');
    }
    const check = await resolve({ host: target.host });
    if (!check.ok) {
      throw new EgressClientError('dns', '目标域名本地解析失败或被拦截');
    }
    const ipv4 = check.addresses.find((entry) => entry.family === 4) ?? check.addresses[0];
    if (ipv4 === undefined) {
      throw new EgressClientError('dns', '目标域名无可用地址');
    }
    addressHost = ipv4.address;
    resolvedIps = check.addresses.map((entry) => entry.address);
    remoteDns = false;
  }

  const socket = await openTcpSocket(config.host, config.port, options);
  try {
    const firstPayload = encodeSocksAddress(addressHost, target.port);
    const stream = new ShadowsocksStream(socket, cipherName, params, masterKey, firstPayload);
    return {
      socket: stream as unknown as net.Socket,
      remoteDns,
      ...(resolvedIps === undefined ? {} : { resolvedIps }),
    };
  } catch (error) {
    destroyQuietly(socket);
    throw toClientError(error);
  }
}
