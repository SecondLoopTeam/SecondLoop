import { useCallback, useRef, useState } from 'react';
import type { MediaKind } from '@secondloop/core';
import { createUploadTarget, submitRelay } from '../api.js';
import { formatBytes } from '@secondloop/ui-canvas';

/**
 * Human relay: replace a failed step's output with content the operator supplies.
 *
 * The bytes have to reach object storage before the control plane can record a relay row —
 * the row only ever carries a `storageUri`, never the content. So the flow is always
 * "ask the control plane for a signed target → PUT the bytes there → submit the relay".
 * Text-like replacements are encoded to UTF-8 and uploaded like any other file, matching how
 * the shell saves an edited artifact body, so a relayed text artifact reads back identically
 * whether it was typed here or in the review modal.
 *
 * Submission has one override: when the shell passes its own `commit` handler (the
 * `onRelay` prop wired into the drawer), this hook hands it the uploaded payload and the
 * shell performs the final `submitRelay`. Absent that handler the hook submits directly, so
 * the panel still works before the shell wiring lands.
 */

/** The server's relay request body, mirroring `RelayStepRequest` in the shared contract. */
export interface RelayPayload {
  storageUri: string;
  type: MediaKind;
  summary: string;
  sizeBytes: number;
  mimeType: string;
  artifactNodeId?: string;
}

/** What the operator filled in: a text body, a file, or neither. */
export interface RelayContent {
  /** The target output artifact's media kind; decides text encoding and file type. */
  media: MediaKind;
  /** Text-like replacement, encoded to UTF-8 bytes. */
  text?: string;
  /** Binary replacement, uploaded byte-for-byte. */
  file?: File;
  /** Which output artifact this replaces, when the failed step produces more than one. */
  artifactNodeId?: string;
}

export type RelayCommit = (payload: RelayPayload) => Promise<void> | void;

/** Front-end ceiling for a single replacement upload (产品裁定 6). */
export const RELAY_MAX_BYTES = 64 * 1024 * 1024;
export const RELAY_MAX_LABEL = '64MB';

/** Filename/content-type for the artifact's own media, so a typed body lands as the right kind. */
function mediaExt(media: MediaKind): { contentType: string; ext: string } {
  switch (media) {
    case 'json':
      return { contentType: 'application/json', ext: 'json' };
    case 'text':
      return { contentType: 'text/plain', ext: 'txt' };
    case 'markdown':
      return { contentType: 'text/markdown', ext: 'md' };
    case 'image':
      return { contentType: 'image/png', ext: 'png' };
    case 'audio':
      return { contentType: 'audio/mpeg', ext: 'mp3' };
    case 'video':
      return { contentType: 'video/mp4', ext: 'mp4' };
    case 'bundle':
      return { contentType: 'application/octet-stream', ext: 'zip' };
  }
}

/**
 * PUT bytes to a signed upload target, failing loudly on a rejected upload.
 *
 * Kept local (as the shell and the empty workbench each do) so the drawer pulls in no shell
 * import cycle. The status mapping is actionable: 413/415/403 are the three the storage
 * layer actually returns, anything else surfaces the server detail.
 */
async function uploadStorageBytes(
  target: string,
  body: BodyInit,
  contentType: string,
): Promise<void> {
  const response = await fetch(target, {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body,
  });
  if (response.ok) return;
  const detail = await response.text().catch(() => '');
  if (response.status === 413) {
    throw new Error(`文件过大，超过 ${RELAY_MAX_LABEL} 上限，请压缩后重试`);
  }
  if (response.status === 415) {
    throw new Error('文件类型不受支持（HTTP 415），请更换文件后重试');
  }
  if (response.status === 403) {
    throw new Error('上传凭证已过期或无效（HTTP 403），请重试');
  }
  throw new Error(
    `上传失败（HTTP ${String(response.status)}）${detail.trim() === '' ? '' : `：${detail.trim().slice(0, 120)}`}`,
  );
}

export interface UseRelayOptions {
  /**
   * The shell's relay handler (bound to the step). When set, the uploaded payload is handed
   * to it and the shell performs `submitRelay`. Preferred over `runId`/`nodeId`.
   */
  commit?: RelayCommit;
  /** Direct-submit fallback used when no `commit` handler is wired. */
  runId?: string | null;
  nodeId?: string;
}

export interface UseRelayResult {
  /** Cannot submit right now: an upload is in flight. */
  disabled: boolean;
  /** An upload (target + bytes + submit) is in progress. */
  uploading: boolean;
  /** The last failure, in plain Chinese, or `null`. */
  error: string | null;
  /** Upload the content and submit the relay. Resolves to whether it succeeded. */
  submit(content: RelayContent): Promise<boolean>;
}

export function useRelay(options: UseRelayOptions = {}): UseRelayResult {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { commit, runId, nodeId } = options;
  const canDirect = runId !== undefined && runId !== null && nodeId !== undefined;

  // 同步防重入：上传/提交是异步的，光看 `uploading` 状态来不及挡双击。
  const inFlightRef = useRef(false);

  const submit = useCallback(
    async (content: RelayContent): Promise<boolean> => {
      if (inFlightRef.current) return false;
      inFlightRef.current = true;
      try {
        if (commit === undefined && !canDirect) {
          setError('接力功能暂不可用，请稍后再试');
          return false;
        }

        const spec = mediaExt(content.media);
        const artifactNodeId = content.artifactNodeId;

        let bytes: BodyInit;
        let contentType: string;
        let fileName: string;
        let sizeBytes: number;
        let summary: string;

        if (content.file !== undefined) {
          if (content.file.size > RELAY_MAX_BYTES) {
            setError(
              `文件大小 ${formatBytes(content.file.size)}，超过 ${RELAY_MAX_LABEL} 上限，请压缩后重试`,
            );
            return false;
          }
          contentType = content.file.type === '' ? spec.contentType : content.file.type;
          bytes = content.file;
          fileName = content.file.name;
          sizeBytes = content.file.size;
          summary = content.file.name;
        } else if (content.text !== undefined && content.text.trim() !== '') {
          const encoded = new TextEncoder().encode(content.text);
          if (encoded.byteLength > RELAY_MAX_BYTES) {
            setError(`内容大小 ${formatBytes(encoded.byteLength)}，超过 ${RELAY_MAX_LABEL} 上限`);
            return false;
          }
          contentType = spec.contentType;
          bytes = encoded;
          fileName = `${artifactNodeId ?? 'relay'}.${spec.ext}`;
          sizeBytes = encoded.byteLength;
          summary = content.text.split('\n')[0]?.slice(0, 80) ?? '';
        } else {
          setError('请先填入替代内容或上传文件');
          return false;
        }

        setError(null);
        setUploading(true);
        try {
          const target = await createUploadTarget({ fileName, contentType });
          await uploadStorageBytes(target.uploadUrl, bytes, contentType);
          const payload: RelayPayload = {
            storageUri: target.storageUri,
            type: content.media,
            summary,
            sizeBytes,
            mimeType: contentType,
            ...(artifactNodeId === undefined ? {} : { artifactNodeId }),
          };
          if (commit !== undefined) await commit(payload);
          else await submitRelay(runId as string, nodeId as string, payload);
          return true;
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
          return false;
        } finally {
          setUploading(false);
        }
      } finally {
        inFlightRef.current = false;
      }
    },
    [commit, canDirect, runId, nodeId],
  );

  return { disabled: uploading, uploading, error, submit };
}
