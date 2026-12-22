/**
 * Pure SOCKS5 CONNECT handshake parser for the browser container's egress entry.
 *
 * Kept as a separate module so the byte-level parser has unit tests: `entrypoint.mjs` only
 * wires it to sockets. It deliberately rejects anything other than CONNECT, IPv4/domain ATYP,
 * no-auth, and a hostname that can safely be interpolated into the relay's one-line handshake.
 */

export const SOCKS_VERSION = 0x05;
export const SOCKS_CMD_CONNECT = 0x01;
export const SOCKS_ATYP_IPV4 = 0x01;
export const SOCKS_ATYP_DOMAIN = 0x03;
export const EGRESS_HANDSHAKE_MAX_BYTES = 512;
/** Hostname syntax safe for `EGRESS <token> <host> <port>\n` (no `\n`, space or `@`). */
export const EGRESS_HOST_PATTERN = /^[A-Za-z0-9._-]{1,253}$/;

/**
 * Parse as much of a SOCKS5 greeting + CONNECT request as `buffer` contains.
 *
 * Returns:
 * - `{ status: 'need_more', greetingAccepted? }` — valid so far, more bytes needed. The caller
 *   replies `[5, 0]` when `greetingAccepted` first becomes true.
 * - `{ status: 'too_long' }` — the buffer exceeded `maxBytes`.
 * - `{ status: 'error', action }` — protocol error; `action` picks the SOCKS5 reply to send.
 * - `{ status: 'ok', host, port, pending }` — CONNECT target plus bytes already past the request.
 */
export function parseSocks5Handshake(buffer, maxBytes = EGRESS_HANDSHAKE_MAX_BYTES) {
  if (buffer.length > maxBytes) return { status: 'too_long' };
  if (buffer.length < 2) return { status: 'need_more' };
  if (buffer[0] !== SOCKS_VERSION) return { status: 'error', action: 'close' };
  const methodCount = buffer[1];
  if (buffer.length < 2 + methodCount) return { status: 'need_more' };
  const methods = buffer.subarray(2, 2 + methodCount);
  if (!methods.includes(0x00)) return { status: 'error', action: 'reject_method' };

  let offset = 2 + methodCount;
  if (buffer.length < offset + 4) return { status: 'need_more', greetingAccepted: true };
  if (buffer[offset] !== SOCKS_VERSION) {
    return { status: 'error', action: 'close', greetingAccepted: true };
  }
  if (buffer[offset + 1] !== SOCKS_CMD_CONNECT) {
    return { status: 'error', action: 'cmd_unsupported', greetingAccepted: true };
  }
  const atyp = buffer[offset + 3];
  let cursor = offset + 4;
  let host;
  if (atyp === SOCKS_ATYP_IPV4) {
    if (buffer.length < cursor + 4 + 2) return { status: 'need_more', greetingAccepted: true };
    host = `${buffer[cursor]}.${buffer[cursor + 1]}.${buffer[cursor + 2]}.${buffer[cursor + 3]}`;
    cursor += 4;
  } else if (atyp === SOCKS_ATYP_DOMAIN) {
    if (buffer.length < cursor + 1) return { status: 'need_more', greetingAccepted: true };
    const length = buffer[cursor];
    cursor += 1;
    if (buffer.length < cursor + length + 2) {
      return { status: 'need_more', greetingAccepted: true };
    }
    host = buffer.subarray(cursor, cursor + length).toString('utf8');
    cursor += length;
  } else {
    return { status: 'error', action: 'atyp_unsupported', greetingAccepted: true };
  }
  const port = buffer.readUInt16BE(cursor);
  cursor += 2;
  if (buffer.length > maxBytes) return { status: 'too_long' };
  if (host === '' || port === 0 || !EGRESS_HOST_PATTERN.test(host)) {
    return { status: 'error', action: 'server_failure', greetingAccepted: true };
  }
  return {
    status: 'ok',
    greetingAccepted: true,
    host,
    port,
    pending: buffer.subarray(cursor),
  };
}
