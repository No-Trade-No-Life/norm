export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export function fail(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): never {
  throw new HttpError(status, code, message, headers);
}
