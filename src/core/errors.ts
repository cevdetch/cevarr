export type StatusCode = 200 | 204 | 302 | 303 | 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

class HttpError extends Error {
  public readonly status: StatusCode;

  public constructor(message: string, status: StatusCode) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

class AppError extends Error {
  public readonly status: StatusCode;

  public constructor(message: string, status: StatusCode = 500) {
    super(message);
    this.name = "AppError";
    this.status = status;
  }
}

export function errorToStatus(error: unknown): StatusCode {
  if (error instanceof HttpError) {
    return error.status;
  }
  if (error instanceof AppError) {
    return error.status;
  }
  return 500;
}

export function redirectTo(path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location: path },
  });
}
