/**
 * Native SOCKS5 (RFC 1928) + username/password auth (RFC 1929) egress client (Issue #57 M3b-1).
 *
 * `dialThroughSocks5` speaks plain SOCKS5; `dialThroughSocks5Tls` first opens TLS to the proxy
 * (SNI = proxy host) and runs the same state machine over the encrypted socket. Both are
 * class R (`remoteDns: true`): the target hostname is sent to the proxy as `ATYP=3` unchanged —
 * the "socks5h" behaviour — so the proxy, not the control plane, does the lookup.
 *
 * Every failure is a fixed Chinese reason + a machine code that maps straight onto
 * `EgressProbeStage`; no path formats `user:password@host` or echoes a credential.
 */
import net from 'node:net';
import {
  EgressClientError,
  SocketReader,
  attachAbort,
  beginIdleTimeout,
  destroyQuietly,
  encodeSocksAddress,
  openTcpSocket,
  openTlsSocket,
  toClientError,
  type EgressClientConfig,
  type EgressClientOptions,
  type EgressClientResult,
  type EgressClientTarget,
} from './egress-client-http.js';

/** SOCKS5 reply codes → a reason the operator can act on, mapped to a probe stage. */
function replyError(code: number): EgressClientError {
  switch (code) {
    case 0x01:
      // SOCKS REP 0x01 is a proxy-side failure and counts against node health; 0x04/0x05 are
      // target-side refusals and must not evict a healthy node.
      return new EgressClientError('error', '代理服务器内部故障', { proxyFault: true });
    case 0x02:
      return new EgressClientError('proxy_handshake', '代理规则禁止该目标');
    case 0x03:
      return new EgressClientError('error', '网络不可达');
    case 0x04:
      return new EgressClientError('error', '目标主机不可达');
    case 0x05:
      return new EgressClientError('proxy_handshake', '目标拒绝连接');
    case 0x06:
      return new EgressClientError('error', 'TTL 过期');
    case 0x07:
      return new EgressClientError('proxy_handshake', '代理不支持该命令');
    case 0x08:
      return new EgressClientError('proxy_handshake', '代理不支持该地址类型');
    default:
      return new EgressClientError('proxy_handshake', '代理返回未知错误');
  }
}

/** Run the SOCKS5 greeting / auth / CONNECT state machine over an open socket. */
async function handshakeSocks5(
  socket: net.Socket,
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions,
): Promise<void> {
  const reader = new SocketReader(socket);
  const stopIdle = beginIdleTimeout(socket, options.timeoutMs, '代理握手超时');
  const detachAbort = attachAbort(socket, options);
  try {
    const hasAuth = config.username !== undefined || config.password !== undefined;
    const methods = hasAuth ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));

    const greeting = await reader.readExact(2);
    if ((greeting[0] ?? 0) !== 0x05) {
      throw new EgressClientError('proxy_handshake', '代理响应版本无效');
    }
    const method = greeting[1] ?? 0xff;
    if (method === 0xff) {
      throw new EgressClientError('auth', '代理拒绝所有认证方式');
    }
    if (method === 0x02) {
      if (!hasAuth) {
        throw new EgressClientError('auth', '代理要求用户名密码认证但未配置凭据');
      }
      const user = Buffer.from(config.username ?? '', 'utf8');
      const password = Buffer.from(config.password ?? '', 'utf8');
      if (user.length > 255 || password.length > 255) {
        throw new EgressClientError('auth', '代理用户名或密码过长');
      }
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, user.length]),
          user,
          Buffer.from([password.length]),
          password,
        ]),
      );
      const authReply = await reader.readExact(2);
      // RFC 1929: VER must be 0x01.
      if ((authReply[0] ?? 0) !== 0x01) {
        throw new EgressClientError('proxy_handshake', '代理认证响应版本无效');
      }
      if ((authReply[1] ?? 0x01) !== 0x00) {
        throw new EgressClientError('auth', '代理用户名密码认证失败');
      }
    } else if (method !== 0x00) {
      throw new EgressClientError('proxy_handshake', '代理选择了不支持的认证方式');
    }

    socket.write(
      Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), encodeSocksAddress(target.host, target.port)]),
    );
    const header = await reader.readExact(4);
    if ((header[0] ?? 0) !== 0x05) {
      throw new EgressClientError('proxy_handshake', '代理响应版本无效');
    }
    // RFC 1928: RSV must be 0x00.
    if ((header[2] ?? 0) !== 0x00) {
      throw new EgressClientError('proxy_handshake', '代理响应保留字段无效');
    }
    const reply = header[1] ?? 0xff;
    if (reply !== 0x00) throw replyError(reply);
    const atyp = header[3] ?? 0xff;
    if (atyp === 0x01) {
      await reader.readExact(4);
    } else if (atyp === 0x04) {
      await reader.readExact(16);
    } else if (atyp === 0x03) {
      const lengthByte = await reader.readExact(1);
      await reader.readExact(lengthByte[0] ?? 0);
    } else {
      throw new EgressClientError('proxy_handshake', '代理响应地址类型无效');
    }
    await reader.readExact(2); // BND.PORT
    reader.release();
  } finally {
    detachAbort();
    stopIdle();
  }
}

/** Plain SOCKS5 proxy. `remoteDns: true` (ATYP=3 keeps the name for the proxy to resolve). */
export async function dialThroughSocks5(
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions = {},
): Promise<EgressClientResult> {
  const socket = await openTcpSocket(config.host, config.port, options);
  try {
    await handshakeSocks5(socket, config, target, options);
    return { socket, remoteDns: true };
  } catch (error) {
    destroyQuietly(socket);
    throw toClientError(error);
  }
}

/** SOCKS5 over TLS (`tls.connect` first, same handshake). `remoteDns: true`. */
export async function dialThroughSocks5Tls(
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions = {},
): Promise<EgressClientResult> {
  const socket = await openTlsSocket(config.host, config.port, {
    ...options,
    serverName: options.serverName ?? config.host,
  });
  try {
    await handshakeSocks5(socket, config, target, options);
    return { socket, remoteDns: true };
  } catch (error) {
    destroyQuietly(socket);
    throw toClientError(error);
  }
}
