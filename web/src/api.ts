import type {
  ApiErrorBody,
  AppSpacesResponse,
  MachineInfo,
  MeResponse,
  PaneCreateResult,
  PushPrefs,
  PushStatusResponse,
  PushTestResponse,
  PutResult,
  RunResult,
  SpaceCreateResult,
  TemplateInfo,
} from "./types";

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

export async function getPushStatus(): Promise<PushStatusResponse> {
  const res = await fetch("/api/push/status", { credentials: "same-origin" });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as PushStatusResponse;
}

export async function subscribePushApi(
  endpoint: string,
  keys: { p256dh: string; auth: string },
  prefs?: PushPrefs,
): Promise<PushStatusResponse> {
  const res = await fetch("/api/push/subscribe", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(prefs ? { endpoint, keys, prefs } : { endpoint, keys }),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as PushStatusResponse;
}

export async function unsubscribePushApi(endpoint?: string): Promise<PushStatusResponse> {
  const res = await fetch("/api/push/unsubscribe", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(endpoint ? { endpoint } : {}),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as PushStatusResponse;
}

export async function updatePushPrefsApi(prefs: PushPrefs): Promise<{ prefs: PushPrefs }> {
  const res = await fetch("/api/push/prefs", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(prefs),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as { prefs: PushPrefs };
}

export async function sendTestPushApi(): Promise<PushTestResponse> {
  const res = await fetch("/api/push/test", {
    method: "POST",
    credentials: "same-origin",
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as PushTestResponse;
}

export async function getAppSpaces(): Promise<AppSpacesResponse> {
  const res = await fetch("/api/app/spaces", { credentials: "same-origin" });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as AppSpacesResponse;
}

export async function createSpaceApi(params: {
  name?: string;
  folder?: string;
  tab?: string;
  argv?: string[];
  task?: string;
  machine?: string;
  focus?: boolean;
}): Promise<SpaceCreateResult> {
  const res = await fetch("/api/app/space/new", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as SpaceCreateResult;
}

export async function closeSpaceApi(id: string): Promise<void> {
  const res = await fetch("/api/app/space/close", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
}

export async function createPaneApi(params: {
  space?: string;
  pane?: string;
  mode: "split-right" | "split-down" | "tab";
  machine?: string;
  name?: string;
  folder?: string;
  argv?: string[];
  task?: string;
  focus?: boolean;
}): Promise<PaneCreateResult> {
  const res = await fetch("/api/app/pane/new", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as PaneCreateResult;
}

export async function closePaneApi(params: {
  pane: string;
  space?: string;
  allow_close_space?: boolean;
}): Promise<{ closed_space?: string }> {
  const res = await fetch("/api/app/pane/close", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  if (res.status === 401) window.dispatchEvent(new Event("herdr-unauthorized"));
  const payload = await readJson(res);
  if (!res.ok) throw errorFrom(payload, res);
  return payload as { closed_space?: string };
}

export async function listTemplates(): Promise<TemplateInfo[]> {
  try {
    const res = await rpc<{ templates?: TemplateInfo[] }>("templates.list", {});
    return Array.isArray(res.templates) ? res.templates.filter((t) => !t.error) : [];
  } catch {
    return [];
  }
}

export async function listMachines(): Promise<MachineInfo[]> {
  try {
    const res = await rpc<{ machines?: MachineInfo[] }>("machine.list", {});
    return Array.isArray(res.machines) ? res.machines : [];
  } catch {
    return [];
  }
}

export async function runTerminalApi(params: {
  argv?: string[];
  line?: string;
  cwd?: string;
  name?: string;
  on?: string;
  keep?: boolean;
}): Promise<RunResult> {
  return rpc<RunResult>("terminal.run", params);
}

const MAX_PUT_BYTES = 8 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function compressOversizedImage(file: File): Promise<{ blob: Blob; name: string } | null> {
  if (!file.type.startsWith("image/") || typeof createImageBitmap !== "function") return null;
  try {
    const bitmap = await createImageBitmap(file);
    const maxEdge = 2048;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
    if (!blob) return null;
    const stem = (file.name || "photo").replace(/\.[^.]+$/, "");
    return { blob, name: `${stem}.jpg` };
  } catch {
    return null;
  }
}

export async function putTerminalFile(terminal: string, file: File): Promise<PutResult> {
  let payloadBlob: Blob = file;
  let filename = file.name?.trim() || (file.type.startsWith("image/") ? `image.${file.type.split("/")[1] || "png"}` : "file.bin");

  if (payloadBlob.size > MAX_PUT_BYTES) {
    const compressed = await compressOversizedImage(file);
    if (compressed && compressed.blob.size <= MAX_PUT_BYTES) {
      payloadBlob = compressed.blob;
      filename = compressed.name;
    } else {
      throw new Error("File is larger than the 8 MB limit");
    }
  }

  const buf = await payloadBlob.arrayBuffer();
  const data = bytesToBase64(new Uint8Array(buf));
  return rpc<PutResult>("terminal.put", { terminal, name: filename, data });
}

export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    return err.hint ? `${err.message} · ${err.hint}` : err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
