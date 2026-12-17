import type { ApiErrorBody, MeResponse } from "./types";

export class ApiError extends Error {
  kind: string;
  hint: string;
  status: number;

  constructor(body: ApiErrorBody, status: number) {
    super(body.message);
    this.name = "ApiError";
    this.kind = body.kind || "error";
    this.hint = body.hint || "";
    this.status = status;
  }
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: { kind: "internal", message: text.slice(0, 240) } };
  }
}

function errorFrom(payload: unknown, res: Response): ApiError {
  const body = (payload as { error?: ApiErrorBody } | null)?.error;
  if (body && typeof body.message === "string") {
    return new ApiError(body, res.status);
  }
  return new ApiError(
    { kind: "internal", message: `request failed (${res.status} ${res.statusText})` },
    res.status,
  );
}

export async function getMe(): Promise<MeResponse | null> {
  const res = await fetch("/api/me", { credentials: "same-origin" });
  if (res.status === 401) return null;
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as MeResponse;
}

export async function pairDevice(code: string, name: string): Promise<void> {
  const res = await fetch("/api/pair", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
}

export async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("/api/rpc", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as T;
}

export function wsUrl(path: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${path}`;
}

export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    return err.hint ? `${err.message} · ${err.hint}` : err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
