/**
 * Native Trojan egress client (Issue #57 M3b-1).
 *
 * Trojan rides a normal TLS connection and has no separate handshake acknowledgement: the client
 * proves itself by opening TLS to the proxy (SNI = node host), then writing a single request
 * line — the hex SHA224 of the credential, CRLF, CMD, ATYP, ADDR, PORT, CRLF — after which the
 * server tunnels bytes to the encoded target. There is no reply to read, so success here means
 * "the request was written on an established TLS connection"; a wrong credential only shows up
 * when the server drops the connection, which the probe path detects by watching the socket.
 *
 * `remoteDns: true` — the Trojan server resolves the target hostname.
 */
import crypto from 'node:crypto';
import {
  EgressClientError,
  destroyQuietly,
  encodeSocksAddress,
  openTlsSocket,
  toClientError,
  type EgressClientConfig,
  type EgressClientOptions,
  type EgressClientResult,
  type EgressClientTarget,
} from './egress-client-http.js';

/** Hex SHA224 of the credential — the Trojan request header. */
function trojanCredentialHeader(password: string): string {
  return crypto.createHash('sha224').update(password, 'utf8').digest('hex');
}

/** Build the Trojan request: `cred CRLF CMD ATYP ADDR PORT CRLF`. */
export function buildTrojanRequest(password: string, target: EgressClientTarget): Buffer {
  return Buffer.concat([
    Buffer.from(`${trojanCredentialHeader(password)}\r\n`, 'latin1'),
    Buffer.from([0x01]), // CMD = CONNECT
    encodeSocksAddress(target.host, target.port),
    Buffer.from('\r\n', 'latin1'),
  ]);
}

/** Trojan tunnel. `remoteDns: true` (the server resolves the target). */
export async function dialThroughTrojan(
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions = {},
): Promise<EgressClientResult> {
  const socket = await openTlsSocket(config.host, config.port, {
    ...options,
    serverName: options.serverName ?? config.host,
  });
  try {
    if (config.password === undefined || config.password === '') {
      throw new EgressClientError('auth', 'Trojan 节点缺少密码');
    }
    socket.write(buildTrojanRequest(config.password, target));
    return { socket, remoteDns: true };
  } catch (error) {
    destroyQuietly(socket);
    throw toClientError(error);
  }
}
