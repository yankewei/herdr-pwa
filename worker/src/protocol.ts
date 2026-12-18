export const BRIDGE_COOKIE = "hp_bridge";
export const BRIDGE_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
export const PING_TEXT = "__herdr_ping__";
export const PONG_TEXT = "__herdr_pong__";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return new Uint8Array(digest);
}

/**
 * Deterministically derives a bridge ID from the bridge's secret.
 * Eliminates registration tables and prevents bridge ID squatting.
 */
export async function deriveBridgeId(secret: string): Promise<string> {
  const digest = await sha256Bytes(`herdr-bridge-v1:${secret}`);
  return bytesToBase64Url(digest.subarray(0, 16));
}

export function normalizePairCode(input: string): string {
  return input.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

export async function hashPairCode(normalizedCode: string): Promise<string> {
  const digest = await sha256Bytes(`herdr-pair-v1:${normalizedCode}`);
  return bytesToHex(digest);
}

export function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie");
  if (!raw) return null;
  const prefix = `${name}=`;
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length).trim();
      if (value) return value;
    }
  }
  return null;
}

export function readBridgeId(request: Request, url: URL): string | null {
  const candidate =
    request.headers.get("x-herdr-bridge")?.trim() ||
    url.searchParams.get("b")?.trim() ||
    readCookie(request, BRIDGE_COOKIE);
  if (!candidate || !BRIDGE_ID_RE.test(candidate)) return null;
  return candidate;
}

export function isValidCloseCode(code: number): boolean {
  return (
    Number.isInteger(code) &&
    ((code >= 1000 && code <= 1003) ||
      (code >= 1007 && code <= 1014) ||
      (code >= 3000 && code <= 4999))
  );
}

export function encodeBinaryFrame(sid: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const sidBytes = encoder.encode(sid);
  const frame = new Uint8Array(1 + sidBytes.length + payload.length);
  frame[0] = sidBytes.length;
  frame.set(sidBytes, 1);
  frame.set(payload, 1 + sidBytes.length);
  return frame;
}

export function decodeBinaryFrame(buf: ArrayBuffer): { sid: string; payload: Uint8Array } | null {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 2) return null;
  const sidLen = bytes[0];
  if (sidLen === 0 || 1 + sidLen > bytes.length) return null;
  const sid = decoder.decode(bytes.subarray(1, 1 + sidLen));
  const payload = bytes.subarray(1 + sidLen);
  return { sid, payload };
}
