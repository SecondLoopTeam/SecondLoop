import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProxyNodeInput, ProxyNodeView, ProxyProtocol } from '@secondloop/core';
import { parseProxyUrl } from '@secondloop/core';
import type { ProxyProbeResponse } from '../api.js';
import { Icon } from '../icons/Icon.js';
import {
  PROTOCOL_OPTIONS,
  REMOTE_DNS_NOTICE,
  SIDECAR_BADGE,
  describeProxyError,
  describeTestFailure,
  formatLatency,
  requiresTunnelCore,
} from './antibot-utils.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * Create / edit one proxy node (Issue #57 M4b).
 *
 * Three rules this form exists to enforce:
 *
 * 1. **A password is never echoed.** Edit mode starts with an empty password box and an "留空表示
 *    不修改" hint; the server never returns the stored value, so there is nothing to prefill.
 * 2. **Paste-and-parse stays inline and leaves nothing behind.** `parseProxyUrl` (frozen in
 *    `@secondloop/core`) answers a machine code plus a Chinese sentence; the sentence is shown in
 *    red under the box — never a `window.alert`, which would block the page and ignore the theme.
 *    On success the pasted link is **cleared from the input**: it carried the credential in clear
 *    text, and an input's value stays in the DOM (and in devtools) after the fields are filled.
 * 3. **The whole credential is replaced, never half of it.** The server has no "merge into the
 *    stored blob" write, so editing one credential field without the password would silently drop
 *    the stored password. Edit mode therefore refuses that submit with an explicit sentence instead of
 *    clearing it quietly; leaving every credential field empty keeps the stored blob untouched.
 * 4. **Remote DNS is declared where it is chosen.** Ticking `remoteDns` prints the same
 *    transparency line the node card carries, so the operator reads the trade-off at the moment
 *    they opt into it.
 */
export interface ProxyNodeFormModalProps {
  mode: 'create' | 'edit';
  /** The node being edited; absent on create. */
  node?: ProxyNodeView;
  /**
   * Probe the already-saved node (edit mode only — a new node has no id to dial yet). The
   * 「测试连通」 button is live exactly when this is provided.
   */
  onTest?: () => Promise<ProxyProbeResponse>;
  onSubmit(request: ProxyNodeInput): Promise<void>;
  onClose(): void;
}

/**
 * The field chrome *without* a width, so a flex row can size its own members.
 *
 * `FIELD_CLASS` adds `w-full`, which is right for a field that owns its column and wrong inside
 * a row: the host/port pair used `w-full` on both members, and an `<input>`'s intrinsic
 * `min-width: auto` then beat every shrink rule — the host collapsed to a ~15px sliver while the
 * fixed-width port pushed the row past the column's padding (R1 P1-1).
 */
const FIELD_BOX_CLASS =
  'h-[30px] rounded-lg border border-border bg-surface px-space-sm font-body-sm text-body-sm text-text-primary placeholder:text-text-secondary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:opacity-50';
const FIELD_CLASS = `${FIELD_BOX_CLASS} w-full`;

/** The Shadowsocks AEAD methods the cipher field suggests (any pasted value is still kept). */
const SS_CIPHER_SUGGESTIONS = [
  'aes-256-gcm',
  'aes-128-gcm',
  'chacha20-ietf-poly1305',
] as const;
/** What a Shadowsocks node gets filled in with so it can be dialled without a typo hunt. */
const DEFAULT_SS_CIPHER = SS_CIPHER_SUGGESTIONS[0];
const LABEL_CLASS = 'font-label-sm text-label-sm text-text-secondary';

let formScopeSeq = 0;

/** Split the tag box (`国内住宅, 家宽`) into the node's tag list. */
function splitTags(raw: string): string[] {
  return raw
    .split(/[,，]/u)
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
}

/**
 * The `extra` keys each protocol can actually carry.
 *
 * A paste is stored verbatim (whatever the link said), but a **manual protocol switch** drops
 * anything the new protocol has no use for: a VLESS `uuid` left over on an HTTP node would be
 * sent inside the credential blob and confuse the dial path, and the reviewer's example was
 * exactly that. Empty lists mean the protocol's credential is username/password only.
 */
const EXTRA_KEYS_BY_PROTOCOL: Record<ProxyProtocol, readonly string[]> = {
  http: [],
  https: [],
  socks5: [],
  'socks5+tls': [],
  trojan: [],
  ss: ['cipher'],
  ss2022: ['cipher'],
  vless: ['uuid', 'sni', 'type', 'security', 'flow', 'path', 'host', 'alpn', 'fp'],
  vmess: ['id', 'aid', 'scy', 'net', 'tls', 'sni', 'host', 'path'],
  hysteria2: ['sni', 'insecure', 'obfs', 'obfs-password'],
};

/** Keep only the `extra` keys the given protocol understands. */
function filterExtraForProtocol(
  protocol: ProxyProtocol,
  extra: Record<string, string>,
): Record<string, string> {
  const allowed = EXTRA_KEYS_BY_PROTOCOL[protocol];
  const kept: Record<string, string> = {};
  for (const key of allowed) {
    const value = extra[key];
    if (value !== undefined) kept[key] = value;
  }
  return kept;
}

/**
 * Whether a protocol's credential is complete without a password.
 *
 * VLESS keeps its key in `extra.uuid` and VMess in `extra.id` (a UUID is key-equivalent, which is
 * why `parseProxyUrl` routes it out of the `username` field); the "you must refill the password"
 * guard therefore must not fire for them when the paste supplied that value.
 */
function hasInlineSecret(protocol: ProxyProtocol, extra: Record<string, string>): boolean {
  if (protocol === 'vless') return (extra['uuid'] ?? '') !== '';
  if (protocol === 'vmess') return (extra['id'] ?? '') !== '';
  return false;
}

export function ProxyNodeFormModal(props: ProxyNodeFormModalProps) {
  const { mode, node } = props;
  const [name, setName] = useState(node?.name ?? '');
  const [protocol, setProtocol] = useState<ProxyProtocol>(node?.protocol ?? 'http');
  const [host, setHost] = useState(node?.host ?? '');
  const [port, setPort] = useState(node === undefined ? '' : String(node.port));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  /**
   * `extra.cipher` (Shadowsocks / SS-2022 method) — a credential-blob field, never echoed in
   * edit mode, and the one `extra` key the operator can type by hand.
   */
  // A brand-new Shadowsocks node would otherwise be submittable with an empty method and then
  // fail to dial; pre-fill the common AEAD method. On an edit `''` means "keep the stored
  // method", which is the only thing the client can promise without echoing it.
  const [cipher, setCipher] = useState(mode === 'create' ? DEFAULT_SS_CIPHER : '');
  /** Every other `parsed.extra` key (`uuid`, `sni`, `path`, …): carried, never echoed. */
  const [extraParams, setExtraParams] = useState<Record<string, string>>({});
  const [tags, setTags] = useState((node?.tags ?? []).join(', '));
  const [remoteDns, setRemoteDns] = useState(node?.remoteDns ?? false);
  const [pasteLink, setPasteLink] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probeNote, setProbeNote] = useState<{ tone: 'ok' | 'fail'; text: string } | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef);
  const scopeRef = useRef(`proxy-node-form-${String((formScopeSeq += 1))}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;

  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (!submitting) closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [submitting]);

  /** Parse the pasted link and fill the fields it can speak for. */
  const parseAndFill = (): void => {
    const result = parseProxyUrl(pasteLink);
    if (!result.ok) {
      setParseError(result.message);
      return;
    }
    const parsed = result.value;
    setParseError(null);
    setProtocol(parsed.protocol);
    setHost(parsed.host);
    setPort(String(parsed.port));
    // Unconditional, never "only when present": pasting a credential-less link after one with a
    // username/password must clear them, or the previous node's credential would be submitted
    // against the new host.
    setUsername(parsed.username ?? '');
    setPassword(parsed.password ?? '');
    if (parsed.name !== undefined && name.trim() === '') setName(parsed.name);
    // `extra` is part of the credential blob (Shadowsocks `cipher`, VLESS `uuid`, `sni`, …); it
    // used to be dropped on the floor, which left every pasted Shadowsocks/VLESS link unusable.
    const { cipher: parsedCipher, ...restExtra } = parsed.extra ?? {};
    // Reset, never merge: a second paste must not inherit the first link's cipher.
    setCipher(parsedCipher ?? '');
    setExtraParams(restExtra);
    // The pasted link is the one place the credential existed in clear text; do not leave it in
    // the input's DOM value now that the fields have taken it.
    setPasteLink('');
    setFormError(null);
  };

  const portNumber = Number(port);
  const portValid = /^\d{1,5}$/u.test(port.trim()) && portNumber >= 1 && portNumber <= 65535;
  const extraParamKeys = Object.keys(extraParams);

  /** Probe the saved node through the control plane's dial path (edit mode only). */
  const runTest = async (): Promise<void> => {
    if (props.onTest === undefined) return;
    setTesting(true);
    setProbeNote(null);
    try {
      const result = await props.onTest();
      setProbeNote(
        result.ok
          ? { tone: 'ok', text: `连通正常 · ${formatLatency(result.latencyMs)}` }
          : { tone: 'fail', text: `连通失败：${describeTestFailure(result.stage)}` },
      );
    } catch (error) {
      setProbeNote({ tone: 'fail', text: describeProxyError(error) });
    } finally {
      setTesting(false);
    }
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setFormError(null);
    if (name.trim() === '') {
      setFormError('请填写代理名称');
      return;
    }
    if (host.trim() === '') {
      setFormError('请填写主机地址');
      return;
    }
    if (!portValid) {
      setFormError('端口需为 1–65535 之间的整数');
      return;
    }
    // A credential is only sent when something was typed: leaving every credential field empty
    // on edit means "keep the stored blob", which is the one thing the client can promise
    // without reading it.
    const extraFields: Record<string, string> = { ...extraParams };
    // The cipher box only belongs to the Shadowsocks protocols; a value left behind by an
    // earlier paste or a protocol switch must not ride an HTTP/SOCKS5 credential.
    if ((protocol === 'ss' || protocol === 'ss2022') && cipher.trim() !== '') {
      extraFields['cipher'] = cipher.trim();
    }
    const extraKeys = Object.keys(extraFields);
    const credentialTyped =
      username.trim() !== '' || password !== '' || extraKeys.length > 0;

    // P2-5: the route replaces the whole credential blob, so filling one credential field while
    // leaving the password box empty would silently wipe the stored secret. Say so and refuse,
    // rather than clearing it without a word. VLESS / VMess are the exception: their key rides in
    // `extra.uuid` / `extra.id`, so a pasted rotation link is a complete credential by itself.
    const secretInExtra = hasInlineSecret(protocol, extraFields);
    if (
      mode === 'edit' &&
      node?.hasCredential === true &&
      credentialTyped &&
      password === '' &&
      !secretInExtra
    ) {
      setFormError(
        '修改用户名或附加参数会整体替换已保存的凭据，请一并重填密码；若只想改其它字段，请把凭据栏全部留空',
      );
      return;
    }
    // Shadowsocks cannot be dialled without its AEAD method, and the method lives in `extra`.
    // That is true whether or not a credential was typed, so a new node is checked
    // unconditionally; an edit is checked once it replaces the blob (a blank edit keeps it).
    const shadowsocks = protocol === 'ss' || protocol === 'ss2022';
    if (shadowsocks && (mode === 'create' || credentialTyped) && cipher.trim() === '') {
      setFormError('Shadowsocks 需填写加密方式（如 aes-256-gcm）');
      return;
    }
    const credential = credentialTyped
      ? {
          ...(username.trim() === '' ? {} : { username: username.trim() }),
          ...(password === '' ? {} : { password }),
          ...(extraKeys.length === 0 ? {} : { extra: extraFields }),
        }
      : undefined;
    const request: ProxyNodeInput = {
      ...(node === undefined ? {} : { id: node.id }),
      name: name.trim(),
      protocol,
      host: host.trim(),
      port: portNumber,
      ...(credential === undefined ? {} : { credential }),
      remoteDns,
      tags: splitTags(tags),
      enabled: node?.enabled ?? true,
    };
    setSubmitting(true);
    try {
      await props.onSubmit(request);
      props.onClose();
    } catch (error) {
      // `saveNode` rethrows the same mapped sentence it put in the section banner, so the form
      // keeps its values and explains itself where the operator is looking.
      setFormError(describeProxyError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proxy-node-form-title"
        className="flex max-h-[calc(100vh-48px)] w-full max-w-[600px] flex-col gap-space-md overflow-y-auto rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start justify-between gap-space-md border-b border-border pb-space-md">
          <div className="flex flex-col gap-1">
            <h2
              id="proxy-node-form-title"
              className="font-title-md text-title-md text-text-primary"
            >
              {mode === 'create' ? '添加代理' : `编辑代理 · ${node?.name ?? ''}`}
            </h2>
            <p className="font-body-sm text-body-sm text-text-secondary">
              凭据加密存入统一密钥保险箱，不进入容器环境变量、日志或运行上下文
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={submitting}
            onClick={props.onClose}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col gap-space-md">
          {/* 粘贴代理链接一键解析 */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-space-sm rounded-lg border border-border/70 bg-surface-sunken/70 p-space-sm">
              <input
                id="proxy-node-paste"
                value={pasteLink}
                onChange={(event) => {
                  setPasteLink(event.target.value);
                  setParseError(null);
                }}
                placeholder="粘贴代理链接（如 http://user:pass@host:port 或 socks5://...）"
                aria-label="粘贴代理链接"
                aria-invalid={parseError !== null}
                className={`${FIELD_CLASS} flex-1 font-mono-sm`}
              />
              <button
                type="button"
                onClick={parseAndFill}
                className="h-[30px] shrink-0 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
              >
                解析填入
              </button>
            </div>
            {parseError === null ? null : (
              <p
                id="proxy-node-paste-error"
                role="alert"
                className="font-label-sm text-label-sm text-danger-ink"
              >
                {parseError}
              </p>
            )}
          </div>

          <div className="grid grid-cols-12 gap-space-md">
            <div className="col-span-4 flex flex-col gap-1">
              <label htmlFor="proxy-node-name" className={LABEL_CLASS}>
                名称
              </label>
              <input
                id="proxy-node-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：广州移动住宅节点"
                className={FIELD_CLASS}
              />
            </div>
            <div className="col-span-3 flex flex-col gap-1">
              <label htmlFor="proxy-node-protocol" className={LABEL_CLASS}>
                协议
              </label>
              <select
                id="proxy-node-protocol"
                value={protocol}
                onChange={(event) => {
                  const next = event.target.value as ProxyProtocol;
                  setProtocol(next);
                  // A protocol switch invalidates the credential extras the paste produced; keep
                  // only what the new protocol can carry (usually nothing) and drop the cipher,
                  // which is a Shadowsocks-only field the operator re-enters for the new protocol.
                  setExtraParams((current) => filterExtraForProtocol(next, current));
                  setCipher(
                    next === 'ss' || next === 'ss2022' ? DEFAULT_SS_CIPHER : '',
                  );
                  setFormError(null);
                }}
                className={FIELD_CLASS}
              >
                {PROTOCOL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            {/* One column wider than the 名称 field: a host like `118.24.1.82` (11 chars at
                mono-sm) plus a 5-digit port does not fit in 4/12, and a host the operator cannot
                read is the same bug as one squeezed to a sliver (R1 P1-1). */}
            <div className="col-span-5 flex flex-col gap-1">
              <label htmlFor="proxy-node-host" className={LABEL_CLASS}>
                主机与端口
              </label>
              <div className="flex min-w-0 items-center gap-1">
                <input
                  id="proxy-node-host"
                  value={host}
                  onChange={(event) => setHost(event.target.value)}
                  placeholder="host"
                  aria-label="主机"
                  className={`${FIELD_BOX_CLASS} min-w-0 flex-1 font-mono-sm`}
                />
                <span className="shrink-0 font-mono-md text-mono-md text-text-secondary">:</span>
                <input
                  id="proxy-node-port"
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  placeholder="port"
                  inputMode="numeric"
                  aria-label="端口"
                  aria-invalid={port.trim() !== '' && !portValid}
                  className={`${FIELD_BOX_CLASS} w-20 shrink-0 font-mono-sm`}
                />
              </div>
            </div>

            <div className="col-span-4 flex flex-col gap-1">
              <label htmlFor="proxy-node-user" className={LABEL_CLASS}>
                用户名（可选）
              </label>
              <input
                id="proxy-node-user"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="username"
                autoComplete="off"
                className={`${FIELD_CLASS} font-mono-sm`}
              />
            </div>
            <div className="col-span-4 flex flex-col gap-1">
              <label htmlFor="proxy-node-secret" className={LABEL_CLASS}>
                密码（可选）
              </label>
              <input
                id="proxy-node-secret"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={mode === 'edit' ? '留空表示不修改' : ''}
                autoComplete="new-password"
                data-proxy-secret="empty"
                className={`${FIELD_CLASS} font-mono-sm`}
              />
              <span className="font-label-sm text-label-sm text-text-secondary/80">
                {mode === 'edit'
                  ? node?.hasCredential === true
                    ? '已配置凭据且永不回显明文；修改任一凭据字段会整体替换已保存的凭据，请把用户名与密码一并重填'
                    : '尚未配置密码，可按需补填；保存后永不回显明文'
                  : '加密存储，保存后永不回显明文'}
              </span>
            </div>
            <div className="col-span-4 flex flex-col gap-1">
              <label htmlFor="proxy-node-tags" className={LABEL_CLASS}>
                地区 / 类型标签
              </label>
              <input
                id="proxy-node-tags"
                value={tags}
                onChange={(event) => setTags(event.target.value)}
                placeholder="例如：国内住宅"
                className={FIELD_CLASS}
              />
            </div>
            {protocol === 'ss' || protocol === 'ss2022' ? (
              <div className="col-span-4 flex flex-col gap-1">
                <label htmlFor="proxy-node-cipher" className={LABEL_CLASS}>
                  加密方式
                </label>
                <input
                  id="proxy-node-cipher"
                  value={cipher}
                  onChange={(event) => setCipher(event.target.value)}
                  placeholder="例如 aes-256-gcm"
                  autoComplete="off"
                  list="proxy-node-cipher-options"
                  className={`${FIELD_CLASS} font-mono-sm`}
                />
                <datalist id="proxy-node-cipher-options">
                  {SS_CIPHER_SUGGESTIONS.map((method) => (
                    <option key={method} value={method} />
                  ))}
                </datalist>
                <span className="font-label-sm text-label-sm text-text-secondary/80">
                  {mode === 'edit'
                    ? '已保存的加密方式不回显，留空表示不修改'
                    : 'Shadowsocks AEAD 加密方式，如 aes-256-gcm / chacha20-ietf-poly1305'}
                </span>
              </div>
            ) : null}
          </div>

          {extraParamKeys.length === 0 ? null : (
            <p
              data-extra-param-keys={extraParamKeys.join(',')}
              className="rounded-lg bg-surface-sunken px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary"
            >
              已从链接解析附加参数：{extraParamKeys.join('、')}（随凭据一并加密提交，不回显明文）
            </p>
          )}

          <div className="flex flex-col gap-1">
            <label className="inline-flex cursor-pointer select-none items-center gap-2">
              <input
                type="checkbox"
                checked={remoteDns}
                onChange={(event) => setRemoteDns(event.target.checked)}
                className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/15"
              />
              <span className="font-body-sm text-body-sm text-text-primary">
                远端 DNS 代理（第三方代理自行解析域名）
              </span>
            </label>
            {remoteDns ? (
              <p
                data-remote-dns-notice="true"
                className="rounded-lg bg-warning-soft/60 px-2.5 py-1.5 font-label-sm text-label-sm text-warning-ink"
              >
                {REMOTE_DNS_NOTICE}
              </p>
            ) : null}
            {requiresTunnelCore(protocol) ? (
              <p
                data-sidecar-notice="true"
                className="rounded-lg bg-surface-sunken px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary"
              >
                {SIDECAR_BADGE}：该协议由运维自行提供非 GPL 隧道核心，镜像默认不打包
              </p>
            ) : null}
          </div>

          {formError === null ? null : (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              {formError}
            </p>
          )}

          {probeNote === null ? null : (
            <p
              data-probe-note={probeNote.tone}
              className={`rounded-lg px-2.5 py-1.5 font-body-sm text-body-sm ${
                probeNote.tone === 'ok'
                  ? 'bg-success-soft/40 text-success-ink'
                  : 'bg-danger-soft/50 text-danger-ink'
              }`}
            >
              {probeNote.text}
            </p>
          )}

          <div className="flex items-center justify-end gap-space-sm border-t border-border pt-space-md">
            <span className="mr-auto font-label-sm text-label-sm text-text-secondary">
              {props.onTest === undefined
                ? '新代理需先保存落库才能拨号，保存后可在卡片上点击「测速」'
                : '测试连通会用已保存的地址与凭据，经统一出口中继真实拨号一次'}
            </span>
            <button
              type="button"
              disabled={submitting || testing || props.onTest === undefined}
              title={
                props.onTest === undefined ? '保存后可测速（新代理尚无节点 ID）' : undefined
              }
              onClick={() => void runTest()}
              className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
            >
              {testing ? '测试中…' : '测试连通'}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="h-7 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-60"
            >
              {submitting ? '保存中…' : '保存代理'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}