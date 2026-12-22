export const SOCKS_VERSION: number;
export const SOCKS_CMD_CONNECT: number;
export const SOCKS_ATYP_IPV4: number;
export const SOCKS_ATYP_DOMAIN: number;
export const EGRESS_HANDSHAKE_MAX_BYTES: number;
export const EGRESS_HOST_PATTERN: RegExp;

export interface SocksHandshakeOk {
  status: 'ok';
  greetingAccepted: true;
  host: string;
  port: number;
  pending: Uint8Array;
}

export type SocksHandshakeParse =
  | { status: 'need_more'; greetingAccepted?: boolean }
  | { status: 'too_long' }
  | { status: 'error'; action: string; greetingAccepted?: boolean }
  | SocksHandshakeOk;

export function parseSocks5Handshake(
  buffer: Uint8Array,
  maxBytes?: number,
): SocksHandshakeParse;
