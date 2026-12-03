import type { ApiError } from '@secondloop/core';

/**
 * One error type for every HTTP call the workbench makes.
 *
 * The status is carried explicitly because the workbench behaves differently per code —
 * a 409 on save means "someone else moved the draft", which is a prompt for the
 * operator, not a failure to report as a broken server.
 */
export class ApiRequestError extends Error {
  readonly status: number;

  constructor(status: number, body: ApiError) {
    super(body.error);
    this.name = 'ApiRequestError';
    this.status = status;
  }
}
