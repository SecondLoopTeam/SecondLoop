import type {
  ApiErrorCode,
  CreateModelRequest,
  CreateProviderRequest,
  ModelDefaultsResponse,
  ModelsResponse,
  ModelKind,
  ProbeRequest,
  ProbeResponse,
  ProvidersResponse,
  SaveModelDefaultsRequest,
  UpdateModelRequest,
  UpdateProviderRequest,
} from '@secondloop/core';
import { operatorToken } from '../../api.js';

/**
 * The model-centre HTTP client (Issue #62, Ticket 1-B).
 *
 * Every path here is fixed by the T1-0 contract and implemented by T1-C; the UI never invents
 * a route. It is deliberately a separate client from `../api.ts` so the settings-centre panel
 * can mock exactly this module in its component tests without touching the workbench's much
 * larger surface.
 *
 * Errors read `{ code, message }` off the response. `message` is already Chinese and safe to
 * show; `code` is retained so the UI can give a friendlier line for the handful of stable
 * codes the contract names (a duplicate model id, a name clash, a channel still in use).
 */

const BASE = '/api';

/** A failed model-centre request. `status === 0` means the request never reached the server. */
export class ModelHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** The `details` object a lifecycle 409 carries (affected workflows, default roles, models). */
  readonly details: unknown;

  constructor(status: number, code: string | undefined, message: string, details?: unknown) {
    super(message);
    this.name = 'ModelHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function authHeaders(json: boolean): HeadersInit {
  const token = operatorToken();
  return {
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token.length === 0 ? {} : { authorization: `Bearer ${token}` }),
  };
}

function statusMessageZh(status: number): string {
  if (status === 401) return '登录已失效，请刷新页面后重试';
  if (status === 403) return '没有权限执行此操作';
  if (status === 404) return '请求的资源不存在';
  if (status === 409) return '操作与当前状态冲突，请刷新后重试';
  if (status === 429) return '请求过于频繁，请稍后再试';
  if (status >= 500) return '服务暂时不可用，请稍后重试';
  return '请求失败，请重试';
}

async function readError(
  response: Response,
): Promise<{ code?: string; message: string; details?: unknown }> {
  let body: { code?: string; message?: string; error?: string; details?: unknown } = {};
  try {
    body = (await response.json()) as {
      code?: string;
      message?: string;
      error?: string;
      details?: unknown;
    };
  } catch {
    // A proxy or crash can answer non-JSON; the status is still the fact that matters.
  }
  return {
    ...(typeof body.code === 'string' ? { code: body.code } : {}),
    message: body.message ?? statusMessageZh(response.status),
    ...(body.details === undefined ? {} : { details: body.details }),
  };
}

async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      headers: authHeaders(body !== undefined),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ModelHttpError(0, 'network', '无法连接服务器，请检查网络后重试');
  }
  if (!response.ok) {
    const { code, message, details } = await readError(response);
    throw new ModelHttpError(response.status, code, message, details);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** Turn any thrown value into one Chinese line an operator can read. Never throws. */
export function describeModelError(error: unknown): string {
  if (error instanceof ModelHttpError) {
    switch (error.code) {
      case 'duplicate_model':
        return '该渠道下已存在相同的模型 ID，请换一个或先删除旧模型';
      case 'duplicate_name':
        return '渠道名称已存在，请换一个名称';
      case 'provider_in_use':
        return error.message || '该渠道仍有关联的模型，无法删除';
      case 'model_kind_unsupported':
        return error.message || '该接口协议不支持此模型类型';
      case 'default_llm_required':
        return error.message || '请先选择主 Agent 默认模型';
      case 'default_kind_mismatch':
        return '选择的模型类型不对，请改选对应类型的默认模型';
      case 'not_found':
        return '请求的资源不存在';
      case 'read_only':
        return '当前部署为只读，无法修改';
      case 'invalid_request':
        return '请求参数有误，请检查后重试';
      case 'conflict':
        return '操作与当前状态冲突，请刷新后重试';
      case 'internal_error':
        return '服务器内部错误，请稍后重试';
      case 'gone':
        return '该接口已停用，请刷新页面后重试';
      case 'protocol_unsupported':
        // Not emitted by the model-centre routes (they report `model_kind_unsupported`);
        // kept only as a fallback while the code remains in the frozen `ApiErrorCode` union.
        return error.message || '该接口协议不支持此操作';
      default:
        return error.message || '操作失败，请重试';
    }
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    // A browser/undici network failure surfaces as a bare English "fetch failed" / "Failed to
    // fetch"; the main path reports a Chinese `ModelHttpError`, so this is only a belt-and-
    // braces fallback to keep raw English out of any operator-facing prompt.
    if (/fetch failed|failed to fetch|networkerror/i.test(message)) {
      return '无法连接服务器，请检查网络后重试';
    }
    if (message !== '') return message;
  }
  return '操作失败，请重试';
}

/* ------------------------------------------------------------------------- *
 * Providers
 * ------------------------------------------------------------------------- */

export function listProviders(): Promise<ProvidersResponse> {
  return request<ProvidersResponse>('/providers', 'GET');
}

export function createProvider(body: CreateProviderRequest): Promise<{ id: string }> {
  return request<{ id: string }>('/providers', 'POST', body);
}

export function updateProvider(
  id: string,
  body: UpdateProviderRequest,
): Promise<{ id: string }> {
  return request<{ id: string }>(`/providers/${encodeURIComponent(id)}`, 'PATCH', body);
}

export function deleteProvider(id: string): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/providers/${encodeURIComponent(id)}`, 'DELETE');
}

/* ------------------------------------------------------------------------- *
 * Models
 * ------------------------------------------------------------------------- */

export function listModels(kind?: ModelKind): Promise<ModelsResponse> {
  const query = kind === undefined ? '' : `?kind=${encodeURIComponent(kind)}`;
  return request<ModelsResponse>(`/models${query}`, 'GET');
}

export function createModel(body: CreateModelRequest): Promise<{ id: string }> {
  return request<{ id: string }>('/models', 'POST', body);
}

export function updateModel(id: string, body: UpdateModelRequest): Promise<{ id: string }> {
  return request<{ id: string }>(`/models/${encodeURIComponent(id)}`, 'PATCH', body);
}

export function deleteModel(id: string): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/models/${encodeURIComponent(id)}`, 'DELETE');
}

export function probe(body: ProbeRequest): Promise<ProbeResponse> {
  const path = body.scope === 'provider' ? '/providers/probe' : '/models/probe';
  return request<ProbeResponse>(path, 'POST', body);
}

/* ------------------------------------------------------------------------- *
 * Defaults
 * ------------------------------------------------------------------------- */

export function getModelDefaults(): Promise<ModelDefaultsResponse> {
  return request<ModelDefaultsResponse>('/models/defaults', 'GET');
}

export function saveModelDefaults(body: SaveModelDefaultsRequest): Promise<ModelDefaultsResponse> {
  return request<ModelDefaultsResponse>('/models/defaults', 'PUT', body);
}

export type { ApiErrorCode };
