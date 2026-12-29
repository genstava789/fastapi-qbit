/**
 * Cloudflare Worker: Resilient Edge Download Proxy & Static Assets SPA Router
 * Reference & architecture inspired by: GoogleDriveIndex (GDI)
 * https://gitlab.com/GoogleDriveIndex/Google-Drive-Index
 *
 * Supported Routes:
 *  - POST   /api/edge/session                 -> Sync OAuth refresh session into AES-GCM HttpOnly cookie & edge memory
 *  - GET    /api/edge/session                 -> Inspect edge session status (never exposes secrets)
 *  - DELETE /api/edge/session                 -> Clear edge session cookie & memory cache
 *  - GET/HEAD /file/:fileId/:fileName         -> Direct edge stream & resumable download from Google Drive API v3
 *  - GET    /file/:fileId/:fileName?view=1    -> Serve interactive Preview UI (SPA)
 *  - GET    /preview/:fileId/:fileName        -> Serve interactive Preview UI (SPA)
 *  - GET/HEAD /download.aspx?id=:id&name=:name -> Direct edge resumable download (GDI style)
 *  - GET/HEAD /proxy/download?id=:id          -> Direct edge resumable download
 *  - GET/HEAD /proxy/stream/:fileId           -> Inline stream for HTML5 / VLC / MPV players
 *  - Default                                  -> Serve SPA static assets
 */

export interface EdgeKVNamespace {
  get: (key: string, type?: "text" | "json") => Promise<any>;
  put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
}

export interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  DEFAULT_BACKEND_URL?: string;
  GDRIVE_CLIENT_ID?: string;
  GDRIVE_CLIENT_SECRET?: string;
  GDRIVE_REFRESH_TOKEN?: string;
  EDGE_SESSION_SECRET?: string;
  GDRIVE_KV?: EdgeKVNamespace;
  /** Optional millisecond timeout overrides */
  TOKEN_FETCH_TIMEOUT_MS?: string;
  UPSTREAM_CONNECT_TIMEOUT_MS?: string;
  OAUTH_REFRESH_TIMEOUT_MS?: string;
}

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

interface RefreshCredentials {
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  backendUrl?: string;
}

interface EdgeSessionPayload {
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  backendUrl?: string;
  updatedAt: number;
}

interface DriveFileMetadata {
  id: string;
  name?: string;
  mimeType?: string;
  size?: string | number;
  fileExtension?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  version?: string;
  headRevisionId?: string;
}

interface CachedFileMetadata {
  meta: DriveFileMetadata;
  cachedAt: number;
}

// ── Tuned Timeouts & Resilience Limits ──────────────────────────────────────
const DEFAULT_OAUTH_REFRESH_TIMEOUT_MS = 25_000;
const DEFAULT_BACKEND_TOKEN_TIMEOUT_MS = 25_000;
const DEFAULT_GDRIVE_META_TIMEOUT_MS = 25_000;
const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 45_000;
const DEFAULT_BACKEND_FALLBACK_CONNECT_TIMEOUT_MS = 25_000;

const METADATA_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_METADATA_CACHE_ENTRIES = 500;
const MAX_REJECTED_TOKENS = 100;
const VERIFIED_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_STREAM_RECONNECTS = 8;
const MAX_UPSTREAM_CONNECT_ATTEMPTS = 3;
const MAX_TOKEN_FETCH_ATTEMPTS = 2;

const EDGE_SESSION_COOKIE = "__qbit_edge_gdrive";
const EDGE_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days
const KV_TOKEN_KEY = "gdrive:access_token";
const KV_CREDS_KEY = "gdrive:refresh_creds";
const DEFAULT_FALLBACK_BACKEND = "https://safe-flax.nyc.boxd.sh";

// ── In-memory Isolate State (warm isolate acceleration) ─────────────────────
let cachedToken: TokenCache | null = null;
let cachedRefreshCreds: RefreshCredentials | null = null;
let inFlightRefresh: Promise<string> | null = null;
const rejectedTokens = new Set<string>();
const verifiedTokens = new Map<string, number>();
const metadataCache = new Map<string, CachedFileMetadata>();
const cryptoKeyCache = new Map<string, CryptoKey>();

/**
 * Reset in-memory Worker isolate state (used by automated tests to simulate cold starts).
 */
export function __resetWorkerStateForTests(): void {
  cachedToken = null;
  cachedRefreshCreds = null;
  inFlightRefresh = null;
  rejectedTokens.clear();
  verifiedTokens.clear();
  metadataCache.clear();
  cryptoKeyCache.clear();
}

const EXTENSION_MIME_MAP: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mkv: "video/x-matroska",
  webm: "video/webm",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  flv: "video/x-flv",
  ts: "video/mp2t",
  m2ts: "video/mp2t",
  ogv: "video/ogg",
  "3gp": "video/3gpp",
  wmv: "video/x-ms-wmv",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
  iso: "application/x-iso9660-image",
  zip: "application/zip",
  rar: "application/vnd.rar",
  "7z": "application/x-7z-compressed",
  tar: "application/x-tar",
  gz: "application/gzip",
};

// Supported Google Workspace export formats
const GDOC_EXPORT_FORMATS: Record<string, { mime: string; ext: string }> = {
  "application/vnd.google-apps.document": { mime: "application/pdf", ext: "pdf" },
  "application/vnd.google-apps.spreadsheet": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ext: "xlsx",
  },
  "application/vnd.google-apps.presentation": { mime: "application/pdf", ext: "pdf" },
  "application/vnd.google-apps.drawing": { mime: "image/png", ext: "png" },
};

// ── Custom Typed Errors ─────────────────────────────────────────────────────
class EdgeTimeoutError extends Error {
  stage: string;
  timeoutMs: number;
  constructor(stage: string, timeoutMs: number) {
    super(`Upstream request timed out after ${timeoutMs}ms (${stage})`);
    this.name = "EdgeTimeoutError";
    this.stage = stage;
    this.timeoutMs = timeoutMs;
  }
}

class EdgeAuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = "EdgeAuthError";
    this.status = status;
  }
}

// ── Basic Helpers ───────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number, min = 1000): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function getOAuthTimeoutMs(env: Env): number {
  return parsePositiveIntEnv(env.OAUTH_REFRESH_TIMEOUT_MS, DEFAULT_OAUTH_REFRESH_TIMEOUT_MS);
}

function getBackendTokenTimeoutMs(env: Env): number {
  return parsePositiveIntEnv(env.TOKEN_FETCH_TIMEOUT_MS, DEFAULT_BACKEND_TOKEN_TIMEOUT_MS);
}

function getUpstreamConnectTimeoutMs(env: Env): number {
  return parsePositiveIntEnv(
    env.UPSTREAM_CONNECT_TIMEOUT_MS,
    DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS
  );
}

function inferStreamMimeType(fileName: string, reportedMime?: string | null): string {
  if (reportedMime && reportedMime !== "application/octet-stream") {
    return reportedMime;
  }
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  return EXTENSION_MIME_MAP[ext] || reportedMime || "application/octet-stream";
}

function sanitizeBearerToken(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  while (/^bearer\s+/i.test(value)) {
    value = value.replace(/^bearer\s+/i, "").trim();
  }
  if (!value || /^bearer$/i.test(value) || /\s/.test(value)) return null;
  return value;
}

function sanitizeCredential(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value || null;
}

function sanitizeBackendUrl(raw?: string | null): string | null {
  const value = sanitizeCredential(raw);
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function parseUtcExpiryMs(raw?: string | number | null): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const asNum = Number(s);
    return Number.isFinite(asNum) && asNum > 0 ? asNum : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    s = `${s}Z`;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function markTokenRejected(token?: string | null): void {
  const clean = sanitizeBearerToken(token);
  if (!clean) return;
  if (rejectedTokens.size >= MAX_REJECTED_TOKENS) {
    const oldest = rejectedTokens.values().next().value;
    if (oldest) rejectedTokens.delete(oldest);
  }
  rejectedTokens.add(clean);
  verifiedTokens.delete(clean);
  if (cachedToken?.accessToken === clean) {
    cachedToken = null;
  }
}

function markTokenVerified(token?: string | null): void {
  const clean = sanitizeBearerToken(token);
  if (!clean) return;
  rejectedTokens.delete(clean);
  if (verifiedTokens.size >= MAX_REJECTED_TOKENS) {
    const oldest = verifiedTokens.keys().next().value;
    if (oldest) verifiedTokens.delete(oldest);
  }
  verifiedTokens.set(clean, Date.now());
}

function isTokenRecentlyVerified(token: string): boolean {
  const ts = verifiedTokens.get(token);
  if (!ts) return false;
  if (Date.now() - ts > VERIFIED_TOKEN_TTL_MS) {
    verifiedTokens.delete(token);
    return false;
  }
  return true;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isTimeoutOrNetworkError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof EdgeTimeoutError) return true;
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError" || err.name === "TypeError") {
      return true;
    }
    const msg = err.message.toLowerCase();
    return (
      msg.includes("timeout") ||
      msg.includes("timed out") ||
      msg.includes("aborted") ||
      msg.includes("network") ||
      msg.includes("connection") ||
      msg.includes("reset")
    );
  }
  return false;
}

/**
 * Fetch wrapper whose timeout ONLY covers DNS/TLS/connect + response headers (TTFB).
 * The timer is cleared immediately once `fetch()` resolves headers so large multi-GB
 * streaming response bodies are NEVER aborted mid-download.
 */
async function fetchWithConnectTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  stage: string,
  parentSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new EdgeTimeoutError(stage, timeoutMs));
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
    return response;
  } catch (err: any) {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
    if (timedOut || err instanceof EdgeTimeoutError || err?.name === "TimeoutError") {
      throw new EdgeTimeoutError(stage, timeoutMs);
    }
    throw err;
  }
}

/**
 * Fetch a small JSON/text response with full request+body timeout and exponential backoff retry.
 */
async function fetchSmallWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  stage: string,
  maxAttempts = MAX_TOKEN_FETCH_ATTEMPTS,
  parentSignal?: AbortSignal
): Promise<{ status: number; ok: boolean; text: string; headers: Headers }> {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    let timedOut = false;

    const onParentAbort = () => controller.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new EdgeTimeoutError(stage, timeoutMs));
    }, timeoutMs);

    try {
      const resp = await fetch(url, { ...init, signal: controller.signal });
      const text = await resp.text();
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);

      if (isRetryableStatus(resp.status) && attempt < maxAttempts) {
        await sleep(300 * attempt);
        continue;
      }

      return { status: resp.status, ok: resp.ok, text, headers: resp.headers };
    } catch (err: any) {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);

      if (parentSignal?.aborted && !timedOut) {
        throw err;
      }

      lastError =
        timedOut || err instanceof EdgeTimeoutError || err?.name === "TimeoutError"
          ? new EdgeTimeoutError(stage, timeoutMs)
          : err;

      if (attempt < maxAttempts && isTimeoutOrNetworkError(lastError)) {
        await sleep(350 * attempt);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Failed during ${stage}`);
}

// ── AES-256-GCM Encrypted HttpOnly Edge Session Cookie ──────────────────────
function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getEdgeSessionCryptoKey(env: Env, origin: string): Promise<CryptoKey> {
  const secretMaterial =
    sanitizeCredential(env.EDGE_SESSION_SECRET) ||
    sanitizeCredential(env.GDRIVE_CLIENT_SECRET) ||
    `qbit-edge-session-v1::${origin}`;

  const existing = cryptoKeyCache.get(secretMaterial);
  if (existing) return existing;

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secretMaterial)
  );
  const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  cryptoKeyCache.set(secretMaterial, key);
  return key;
}

async function sealEdgeSession(
  payload: EdgeSessionPayload,
  env: Env,
  origin: string
): Promise<string> {
  const key = await getEdgeSessionCryptoKey(env, origin);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  const cipherBytes = new Uint8Array(encrypted);
  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return `v1.${bytesToBase64Url(combined)}`;
}

async function unsealEdgeSession(
  cookieValue: string,
  env: Env,
  origin: string
): Promise<EdgeSessionPayload | null> {
  try {
    if (!cookieValue.startsWith("v1.")) return null;
    const raw = base64UrlToBytes(cookieValue.slice(3));
    if (raw.length <= 12) return null;
    const iv = raw.subarray(0, 12);
    const ciphertext = raw.subarray(12);
    const key = await getEdgeSessionCryptoKey(env, origin);
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    const parsed = JSON.parse(new TextDecoder().decode(decrypted));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      refreshToken: sanitizeCredential(parsed.refreshToken) || undefined,
      clientId: sanitizeCredential(parsed.clientId) || undefined,
      clientSecret: sanitizeCredential(parsed.clientSecret) || undefined,
      backendUrl: sanitizeBackendUrl(parsed.backendUrl) || undefined,
      updatedAt: Number(parsed.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

function getCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

async function readEdgeSessionFromRequest(
  request: Request,
  env: Env,
  origin: string
): Promise<EdgeSessionPayload | null> {
  const cookieVal = getCookieValue(request.headers.get("Cookie"), EDGE_SESSION_COOKIE);
  if (!cookieVal) return null;
  return unsealEdgeSession(cookieVal, env, origin);
}

// ── Metadata Cache & HTTP Resume Helpers ────────────────────────────────────
function getCachedMetadata(fileId: string): DriveFileMetadata | null {
  const entry = metadataCache.get(fileId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > METADATA_CACHE_TTL_MS) {
    metadataCache.delete(fileId);
    return null;
  }
  return entry.meta;
}

function setCachedMetadata(fileId: string, meta: DriveFileMetadata): void {
  if (metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const oldestKey = metadataCache.keys().next().value;
    if (oldestKey) metadataCache.delete(oldestKey);
  }
  metadataCache.set(fileId, { meta, cachedAt: Date.now() });
}

export function buildStrongETag(fileId: string, meta: DriveFileMetadata | null): string | null {
  if (!meta) return null;
  if (meta.md5Checksum) {
    return `"${meta.md5Checksum}"`;
  }
  if (meta.headRevisionId) {
    return `"${fileId}-${meta.headRevisionId}"`;
  }
  if (meta.version) {
    return `"${fileId}-v${meta.version}"`;
  }
  if (meta.size !== undefined && meta.modifiedTime) {
    const ts = Date.parse(meta.modifiedTime);
    if (Number.isFinite(ts)) {
      return `"${fileId}-${meta.size}-${ts}"`;
    }
  }
  return null;
}

function formatHttpDate(isoDate?: string | null): string | null {
  if (!isoDate) return null;
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toUTCString();
}

export function isIfRangeSatisfied(
  ifRangeHeader: string | null,
  etag: string | null,
  lastModified: string | null
): boolean {
  if (!ifRangeHeader) return true;
  const value = ifRangeHeader.trim();
  if (!value) return true;

  // Entity-tag comparison (RFC 9110 §13.1.5: strong comparison only, weak tags never match)
  if (value.startsWith('"') || value.startsWith("W/")) {
    if (value.startsWith("W/") || !etag || etag.startsWith("W/")) {
      return false;
    }
    return value === etag;
  }

  // HTTP-date comparison
  if (!lastModified) return false;
  if (value === lastModified) return true;
  const reqTs = Date.parse(value);
  const resTs = Date.parse(lastModified);
  if (!Number.isFinite(reqTs) || !Number.isFinite(resTs)) return false;
  return Math.floor(reqTs / 1000) === Math.floor(resTs / 1000);
}

export type ParsedByteRange =
  | { kind: "valid"; start: number; end: number }
  | { kind: "unsatisfiable" }
  | { kind: "passthrough" };

export function parseSingleByteRange(rangeHeader: string, totalSize: number): ParsedByteRange {
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { kind: "passthrough" };
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) {
    return { kind: "passthrough" };
  }
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { kind: "unsatisfiable" };
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: "unsatisfiable" };

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { kind: "unsatisfiable" };

  // Suffix range: bytes=-N (last N bytes)
  if (!startStr && endStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    const start = Math.max(0, totalSize - suffix);
    return { kind: "valid", start, end: totalSize - 1 };
  }

  // Open-ended range: bytes=N-
  const start = Number(startStr);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
    return { kind: "unsatisfiable" };
  }
  if (!endStr) {
    return { kind: "valid", start, end: totalSize - 1 };
  }

  // Bounded range: bytes=N-M
  const rawEnd = Number(endStr);
  if (!Number.isFinite(rawEnd) || rawEnd < start) {
    return { kind: "unsatisfiable" };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: "valid", start, end };
}

function buildContentDisposition(fileName: string, isInline: boolean): string {
  const cleanAscii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "");
  const utf8Encoded = encodeURIComponent(fileName);
  return isInline
    ? `inline; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`
    : `attachment; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`;
}

function buildCommonDownloadHeaders(
  fileName: string,
  mimeType: string,
  isInline: boolean,
  etag: string | null,
  lastModified: string | null,
  allowRanges = true
): Headers {
  const headers = new Headers();
  headers.set("Content-Disposition", buildContentDisposition(fileName, isInline));
  headers.set("Content-Type", mimeType);
  headers.set("Accept-Ranges", allowRanges ? "bytes" : "none");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type, ETag, Last-Modified, X-Accelerated-By, X-Resume-Supported"
  );
  headers.set("X-Accelerated-By", "Cloudflare Workers Edge (GDI Proxy)");
  headers.set("X-Resume-Supported", allowRanges ? "true" : "false");
  // private, no-transform ensures intermediaries/CDN never gzip or alter byte offsets while
  // allowing browsers and download managers to safely pause and resume via ETag/Last-Modified.
  headers.set("Cache-Control", "private, no-transform");
  headers.set("Vary", "Range, Authorization");
  if (etag) headers.set("ETag", etag);
  if (lastModified) headers.set("Last-Modified", lastModified);
  return headers;
}

// ── OAuth Token Refresh & Multi-Layer Resolution ────────────────────────────
async function persistTokenToKv(env: Env, token: TokenCache): Promise<void> {
  if (!env.GDRIVE_KV) return;
  try {
    const ttlSeconds = Math.max(60, Math.floor((token.expiresAt - Date.now()) / 1000));
    await env.GDRIVE_KV.put(KV_TOKEN_KEY, JSON.stringify(token), { expirationTtl: ttlSeconds });
  } catch {
    // Non-fatal KV write failure
  }
}

async function persistCredsToKv(env: Env, creds: RefreshCredentials): Promise<void> {
  if (!env.GDRIVE_KV) return;
  try {
    await env.GDRIVE_KV.put(KV_CREDS_KEY, JSON.stringify(creds), {
      expirationTtl: EDGE_SESSION_MAX_AGE_SECONDS,
    });
  } catch {
    // Non-fatal KV write failure
  }
}

async function refreshViaGoogleOAuth(
  clientId: string,
  clientSecret: string | undefined,
  refreshToken: string,
  env: Env,
  parentSignal?: AbortSignal
): Promise<{ ok: true; token: TokenCache } | { ok: false; errorCode?: string; timedOut?: boolean; status?: number }> {
  const params = new URLSearchParams({
    client_id: clientId,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  if (clientSecret) {
    params.append("client_secret", clientSecret);
  }

  try {
    const res = await fetchSmallWithRetry(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
      getOAuthTimeoutMs(env),
      "google-oauth-refresh",
      MAX_TOKEN_FETCH_ATTEMPTS,
      parentSignal
    );

    let data: any = {};
    try {
      data = res.text ? JSON.parse(res.text) : {};
    } catch {
      data = {};
    }

    if (!res.ok) {
      return {
        ok: false,
        errorCode: data?.error || `http_${res.status}`,
        status: res.status,
      };
    }

    const token = sanitizeBearerToken(data?.access_token);
    if (!token) {
      return { ok: false, errorCode: "missing_access_token", status: res.status };
    }

    const expiresIn = Number(data.expires_in || 3600);
    const cacheEntry: TokenCache = {
      accessToken: token,
      expiresAt: Date.now() + Math.max(60, expiresIn - 300) * 1000,
    };
    rejectedTokens.delete(token);
    markTokenVerified(token);
    return { ok: true, token: cacheEntry };
  } catch (err) {
    return {
      ok: false,
      errorCode: err instanceof EdgeTimeoutError ? "timeout" : "network_error",
      timedOut: err instanceof EdgeTimeoutError,
    };
  }
}

interface TokenResolveContext {
  backendBase: string;
  explicitBackendProvided: boolean;
  env: Env;
  request: Request;
  origin: string;
  forceRefresh?: boolean;
  explicitToken?: string | null;
  rejectedToken?: string | null;
}

async function resolveFreshAccessToken(ctx: TokenResolveContext): Promise<string> {
  const { backendBase, explicitBackendProvided, env, request, origin, rejectedToken } = ctx;
  const now = Date.now();
  const triedCredKeys = new Set<string>();
  let sawTimeoutError: EdgeTimeoutError | null = null;
  const failureReasons: string[] = [];

  const tryDirectRefresh = async (
    creds: RefreshCredentials,
    sourceLabel: string
  ): Promise<string | null> => {
    const key = `${creds.refreshToken}:${creds.clientId}:${creds.clientSecret || ""}`;
    if (triedCredKeys.has(key)) return null;
    triedCredKeys.add(key);

    const res = await refreshViaGoogleOAuth(
      creds.clientId,
      creds.clientSecret,
      creds.refreshToken,
      env,
      request.signal
    );
    if (res.ok) {
      cachedToken = res.token;
      cachedRefreshCreds = creds;
      void persistTokenToKv(env, res.token);
      return res.token.accessToken;
    }

    if (res.timedOut) {
      sawTimeoutError = new EdgeTimeoutError(`oauth-refresh:${sourceLabel}`, getOAuthTimeoutMs(env));
    }
    failureReasons.push(`${sourceLabel}:${res.errorCode || "failed"}`);
    if (res.errorCode === "invalid_grant" && cachedRefreshCreds?.refreshToken === creds.refreshToken) {
      cachedRefreshCreds = null;
    }
    return null;
  };

  // 1. Direct refresh via Cloudflare Worker environment secrets (fastest & survives cold starts)
  const envRefresh = sanitizeCredential(env.GDRIVE_REFRESH_TOKEN);
  const envClientId = sanitizeCredential(env.GDRIVE_CLIENT_ID);
  const envClientSecret = sanitizeCredential(env.GDRIVE_CLIENT_SECRET) || undefined;
  if (envRefresh && envClientId) {
    const tok = await tryDirectRefresh(
      { refreshToken: envRefresh, clientId: envClientId, clientSecret: envClientSecret },
      "worker-env"
    );
    if (tok) return tok;
  }

  // 2. Encrypted HttpOnly Edge Session Cookie (survives 4+ hour pauses, cold starts & offline VPS!)
  const cookieSession = await readEdgeSessionFromRequest(request, env, origin);
  if (cookieSession?.refreshToken && cookieSession?.clientId) {
    const tok = await tryDirectRefresh(
      {
        refreshToken: cookieSession.refreshToken,
        clientId: cookieSession.clientId,
        clientSecret: cookieSession.clientSecret,
        backendUrl: cookieSession.backendUrl,
      },
      "edge-cookie"
    );
    if (tok) return tok;
  }

  // 3. In-memory cached refresh credentials (learned from /api/edge/session or previous backend sync)
  if (cachedRefreshCreds?.refreshToken && cachedRefreshCreds?.clientId) {
    const tok = await tryDirectRefresh(cachedRefreshCreds, "isolate-creds");
    if (tok) return tok;
  }

  // 4. Optional Cloudflare KV namespace (if bound)
  if (env.GDRIVE_KV) {
    try {
      const kvTok = (await env.GDRIVE_KV.get(KV_TOKEN_KEY, "json")) as TokenCache | null;
      const cleanKvTok = sanitizeBearerToken(kvTok?.accessToken);
      if (
        cleanKvTok &&
        cleanKvTok !== rejectedToken &&
        !rejectedTokens.has(cleanKvTok) &&
        Number(kvTok?.expiresAt) > now + 60_000
      ) {
        cachedToken = { accessToken: cleanKvTok, expiresAt: Number(kvTok!.expiresAt) };
        markTokenVerified(cleanKvTok);
        return cleanKvTok;
      }

      const kvCreds = (await env.GDRIVE_KV.get(KV_CREDS_KEY, "json")) as RefreshCredentials | null;
      if (kvCreds?.refreshToken && kvCreds?.clientId) {
        const tok = await tryDirectRefresh(kvCreds, "edge-kv");
        if (tok) return tok;
      }
    } catch {
      // Ignore KV read failures
    }
  }

  // 5. Fallback: Retrieve/refresh active token from FastAPI backend with generous timeout & retry
  const effectiveBackendBase =
    (explicitBackendProvided ? backendBase : null) ||
    cookieSession?.backendUrl ||
    cachedRefreshCreds?.backendUrl ||
    backendBase;

  if (effectiveBackendBase) {
    const query = ctx.forceRefresh ? "?force_refresh=true" : "";
    const tokenUrl = `${effectiveBackendBase.replace(/\/+$/, "")}/api/v1/drive/token${query}`;
    const timeoutMs = getBackendTokenTimeoutMs(env);

    try {
      const resp = await fetchSmallWithRetry(
        tokenUrl,
        {
          method: "GET",
          headers: { Accept: "application/json" },
        },
        timeoutMs,
        "backend-token-fetch",
        MAX_TOKEN_FETCH_ATTEMPTS,
        request.signal
      );

      if (!resp.ok && ctx.forceRefresh && resp.status === 401) {
        // Fallback: if backend holds a freshly synced manual token without refresh_token,
        // force_refresh=true returns 401; retry non-forced and verify token is fresh & distinct.
        const fallbackTokenUrl = `${effectiveBackendBase.replace(/\/+$/, "")}/api/v1/drive/token`;
        const nonForcedResp = await fetchSmallWithRetry(
          fallbackTokenUrl,
          { method: "GET", headers: { Accept: "application/json" } },
          timeoutMs,
          "backend-token-fetch",
          1,
          request.signal
        );
        if (nonForcedResp.ok) {
          resp.ok = true;
          resp.status = nonForcedResp.status;
          resp.text = nonForcedResp.text;
        }
      }

      if (resp.ok) {
        let tokenData: any = {};
        try {
          tokenData = resp.text ? JSON.parse(resp.text) : {};
        } catch {
          tokenData = {};
        }

        const backendToken = sanitizeBearerToken(tokenData.access_token);
        const backendRefresh = sanitizeCredential(tokenData.refresh_token);
        const backendClientId = sanitizeCredential(tokenData.client_id);
        const backendClientSecret = sanitizeCredential(tokenData.client_secret) || undefined;
        const parsedExpiry = parseUtcExpiryMs(tokenData.expiry);

        if (backendRefresh && backendClientId) {
          cachedRefreshCreds = {
            refreshToken: backendRefresh,
            clientId: backendClientId,
            clientSecret: backendClientSecret,
            backendUrl: effectiveBackendBase,
          };
          void persistCredsToKv(env, cachedRefreshCreds);
        }

        const isStaleOrRejected =
          !backendToken ||
          rejectedTokens.has(backendToken) ||
          (rejectedToken !== null && rejectedToken !== undefined && backendToken === rejectedToken) ||
          (parsedExpiry !== null && parsedExpiry <= now + 30_000);

        if (backendToken && !isStaleOrRejected) {
          cachedToken = {
            accessToken: backendToken,
            expiresAt: parsedExpiry
              ? Math.min(parsedExpiry - 60_000, now + 3000 * 1000)
              : now + 3000 * 1000,
          };
          markTokenVerified(backendToken);
          void persistTokenToKv(env, cachedToken);
          return backendToken;
        }

        if (backendRefresh && backendClientId) {
          const tok = await tryDirectRefresh(
            {
              refreshToken: backendRefresh,
              clientId: backendClientId,
              clientSecret: backendClientSecret,
              backendUrl: effectiveBackendBase,
            },
            "backend-creds"
          );
          if (tok) return tok;
        }

        failureReasons.push("backend:stale_or_missing_token");
      } else {
        failureReasons.push(`backend:http_${resp.status}`);
      }
    } catch (err) {
      if (err instanceof EdgeTimeoutError) {
        sawTimeoutError = err;
        failureReasons.push("backend:timeout");
      } else {
        failureReasons.push(`backend:${err instanceof Error ? err.message : "unreachable"}`);
      }
    }
  }

  if (sawTimeoutError) {
    throw sawTimeoutError;
  }

  throw new EdgeAuthError(
    `Google Drive access token expired and could not be refreshed automatically (${failureReasons.join(", ") || "no refresh credentials"}). Open /drive to refresh your session and retry.`,
    401
  );
}

/**
 * Obtain a valid Google Drive OAuth access token with rejected-token tracking
 * and in-flight refresh deduplication (prevents thundering herd on multi-connection resume).
 */
async function getAccessToken(ctx: TokenResolveContext): Promise<string> {
  const { forceRefresh = false, explicitToken, rejectedToken } = ctx;
  const now = Date.now();

  if (rejectedToken) {
    markTokenRejected(rejectedToken);
  }

  const cleanExplicit = sanitizeBearerToken(explicitToken);

  // Fast path: non-forced request with an explicit token that hasn't been rejected yet
  if (!forceRefresh && cleanExplicit && !rejectedTokens.has(cleanExplicit)) {
    return cleanExplicit;
  }

  // Fast path: valid warm cached token that isn't the rejected token
  // (Crucial when multiple parallel Range requests fail with the same expired URL token:
  // once request #1 refreshes cachedToken, requests #2..N reuse it immediately in 0ms!)
  if (
    cachedToken &&
    cachedToken.expiresAt > now + 60_000 &&
    !rejectedTokens.has(cachedToken.accessToken) &&
    cachedToken.accessToken !== rejectedToken &&
    (!forceRefresh || (rejectedToken && cachedToken.accessToken !== rejectedToken))
  ) {
    return cachedToken.accessToken;
  }

  // Deduplicate concurrent refresh attempts across parallel Range connections (IDM / Chrome / Video.js)
  if (inFlightRefresh) {
    try {
      const sharedToken = await inFlightRefresh;
      if (sharedToken && sharedToken !== rejectedToken && !rejectedTokens.has(sharedToken)) {
        return sharedToken;
      }
    } catch {
      // Allow this caller to retry if the previous shared refresh failed (e.g. different request cookie)
    }
  }

  const refreshPromise = resolveFreshAccessToken(ctx);
  inFlightRefresh = refreshPromise;
  try {
    return await refreshPromise;
  } finally {
    if (inFlightRefresh === refreshPromise) {
      inFlightRefresh = null;
    }
  }
}

/**
 * Fetch file metadata from Google Drive API v3 (with ETag/Last-Modified fields & retry/timeout).
 */
async function fetchFileMetadata(
  fileId: string,
  token: string,
  env: Env,
  parentSignal?: AbortSignal
): Promise<{ meta: DriveFileMetadata | null; status: number }> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?fields=id,name,mimeType,size,fileExtension,md5Checksum,modifiedTime,version,headRevisionId&supportsAllDrives=true`;

  const res = await fetchSmallWithRetry(
    url,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    },
    DEFAULT_GDRIVE_META_TIMEOUT_MS,
    "gdrive-metadata",
    MAX_UPSTREAM_CONNECT_ATTEMPTS,
    parentSignal
  );

  if (!res.ok) {
    return { meta: null, status: res.status };
  }

  try {
    const meta = JSON.parse(res.text) as DriveFileMetadata;
    markTokenVerified(token);
    setCachedMetadata(fileId, meta);
    return { meta, status: res.status };
  } catch {
    return { meta: null, status: 502 };
  }
}

/**
 * Open a Google Drive alt=media upstream fetch with connect-only timeout, 401 refresh,
 * and transient error retries (429 / 5xx / connect timeout).
 */
async function openGDriveMediaWithRetry(
  fileId: string,
  rangeHeader: string | null,
  initialToken: string,
  tokenCtx: Omit<TokenResolveContext, "forceRefresh" | "rejectedToken">,
  allowRefresh = true
): Promise<{ response: Response; token: string }> {
  const gdriveMediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?alt=media&supportsAllDrives=true`;

  let token = initialToken;
  let refreshedOnce = false;
  let lastError: unknown = null;
  const connectTimeoutMs = getUpstreamConnectTimeoutMs(tokenCtx.env);

  for (let attempt = 1; attempt <= MAX_UPSTREAM_CONNECT_ATTEMPTS; attempt++) {
    const driveHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (rangeHeader) {
      driveHeaders["Range"] = rangeHeader;
    }

    try {
      const resp = await fetchWithConnectTimeout(
        gdriveMediaUrl,
        { method: "GET", headers: driveHeaders },
        connectTimeoutMs,
        "gdrive-media-connect",
        tokenCtx.request.signal
      );

      // Handle expired/invalid token seamlessly
      if (resp.status === 401 && allowRefresh && !refreshedOnce) {
        await resp.body?.cancel().catch(() => {});
        refreshedOnce = true;
        token = await getAccessToken({
          ...tokenCtx,
          forceRefresh: true,
          rejectedToken: token,
        });
        // Retry immediately without penalizing transient attempt count
        attempt = Math.max(0, attempt - 1);
        continue;
      }

      // Retry transient upstream errors before headers are sent to the client
      if (isRetryableStatus(resp.status) && attempt < MAX_UPSTREAM_CONNECT_ATTEMPTS) {
        await resp.body?.cancel().catch(() => {});
        await sleep(400 * Math.pow(2, attempt - 1));
        continue;
      }

      if (resp.ok || resp.status === 206) {
        markTokenVerified(token);
      }

      return { response: resp, token };
    } catch (err) {
      if (tokenCtx.request.signal.aborted && !(err instanceof EdgeTimeoutError)) {
        throw err;
      }
      lastError = err;
      if (attempt < MAX_UPSTREAM_CONNECT_ATTEMPTS && isTimeoutOrNetworkError(err)) {
        await sleep(500 * Math.pow(2, attempt - 1));
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Failed to connect to Google Drive media stream");
}

/**
 * Pull-based resilient ReadableStream for large Google Drive files:
 * - Zero overhead & strict O(1) backpressure when healthy (1 subrequest).
 * - If Google Drive drops a long-lived stream mid-download (e.g. after 50-60 minutes),
 *   transparently refreshes OAuth token and resumes upstream from the exact next byte
 *   with strict 206 + Content-Range validation so the client receives uninterrupted,
 *   bit-exact data.
 */
function createResilientDriveStream(params: {
  initialResponse: Response;
  rangeStart: number;
  rangeEnd: number;
  fileId: string;
  initialToken: string;
  tokenCtx: Omit<TokenResolveContext, "forceRefresh" | "rejectedToken">;
}): ReadableStream<Uint8Array> {
  const { initialResponse, rangeStart, rangeEnd, fileId, initialToken, tokenCtx } = params;
  const expectedBytes = rangeEnd - rangeStart + 1;

  let bytesForwarded = 0;
  let currentToken = initialToken;
  let currentReader: ReadableStreamDefaultReader<Uint8Array> | null =
    initialResponse.body?.getReader() || null;
  let reconnectCount = 0;
  let cancelled = false;

  const closeCurrentReader = async () => {
    const reader = currentReader;
    currentReader = null;
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors on already-closed streams
      }
    }
  };

  const attemptReconnect = async (): Promise<boolean> => {
    while (!cancelled && reconnectCount < MAX_STREAM_RECONNECTS) {
      reconnectCount++;
      const backoffMs = Math.min(500 * Math.pow(2, reconnectCount - 1), 5000);
      await sleep(backoffMs);
      if (cancelled || tokenCtx.request.signal.aborted) return false;

      const nextStart = rangeStart + bytesForwarded;
      if (nextStart > rangeEnd) return true;

      try {
        // Proactively refresh token on reconnect #2+ or if cached token is near expiry
        let reconnectToken = currentToken;
        if (reconnectCount >= 2 || (cachedToken && cachedToken.expiresAt <= Date.now() + 120_000)) {
          try {
            reconnectToken = await getAccessToken({
              ...tokenCtx,
              forceRefresh: true,
            });
          } catch {
            // Fall through and let openGDriveMediaWithRetry handle 401 if needed
          }
        }

        const { response, token } = await openGDriveMediaWithRetry(
          fileId,
          `bytes=${nextStart}-${rangeEnd}`,
          reconnectToken,
          tokenCtx,
          true
        );
        currentToken = token;

        // Data integrity guard: mid-stream reconnect MUST return 206 starting at exact nextStart
        if (response.status !== 206) {
          await response.body?.cancel().catch(() => {});
          console.warn(
            `Mid-stream reconnect for ${fileId} returned HTTP ${response.status} instead of 206; rejecting to prevent corruption.`
          );
          if (
            response.status === 200 ||
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status === 416
          ) {
            return false;
          }
          continue;
        }

        const contentRange = (response.headers.get("Content-Range") || "").trim().toLowerCase();
        const expectedPrefix = `bytes ${nextStart}-`;
        if (contentRange && !contentRange.startsWith(expectedPrefix)) {
          await response.body?.cancel().catch(() => {});
          console.warn(
            `Mid-stream reconnect Content-Range mismatch for ${fileId}: got "${contentRange}", expected "${expectedPrefix}*"`
          );
          continue;
        }

        if (!response.body) continue;
        currentReader = response.body.getReader();
        return true;
      } catch (err) {
        console.warn(`Mid-stream reconnect attempt #${reconnectCount} failed for ${fileId}:`, err);
      }
    }
    return false;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!cancelled) {
        if (bytesForwarded >= expectedBytes) {
          await closeCurrentReader();
          controller.close();
          return;
        }

        if (!currentReader) {
          const ok = await attemptReconnect();
          if (!ok) {
            if (!cancelled) {
              controller.error(
                new Error(
                  `Upstream Google Drive stream interrupted at byte ${rangeStart + bytesForwarded} of ${rangeEnd + 1}`
                )
              );
            }
            return;
          }
          continue;
        }

        try {
          const { done, value } = await currentReader.read();
          if (!done && value) {
            if (value.byteLength === 0) continue;
            const remaining = expectedBytes - bytesForwarded;
            const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            bytesForwarded += chunk.byteLength;
            controller.enqueue(chunk);
            if (bytesForwarded >= expectedBytes) {
              await closeCurrentReader();
              controller.close();
            }
            return;
          }

          // Reader reached EOF
          await closeCurrentReader();
          if (bytesForwarded >= expectedBytes) {
            controller.close();
            return;
          }

          // Premature EOF from upstream -> loop will trigger attemptReconnect()
          console.warn(
            `Premature upstream EOF for ${fileId} at byte ${rangeStart + bytesForwarded}/${rangeEnd + 1}; reconnecting...`
          );
        } catch (readErr) {
          await closeCurrentReader();
          if (cancelled) return;
          console.warn(
            `Upstream read error for ${fileId} at byte ${rangeStart + bytesForwarded}/${rangeEnd + 1}; reconnecting:`,
            readErr
          );
        }
      }
    },
    async cancel() {
      cancelled = true;
      await closeCurrentReader();
    },
  });
}

// ── Edge Session Management Endpoints (/api/edge/session) ───────────────────
function isSameOriginMutationAllowed(request: Request, url: URL): boolean {
  const originHeader = request.headers.get("Origin");
  if (originHeader && originHeader !== url.origin) {
    return false;
  }
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  return true;
}

async function handleEdgeSessionRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const isHttps = url.protocol === "https:";
  const secureFlag = isHttps ? "; Secure" : "";

  if (request.method === "GET") {
    const cookieSession = await readEdgeSessionFromRequest(request, env, url.origin);
    const hasEnvRefresh = Boolean(
      sanitizeCredential(env.GDRIVE_REFRESH_TOKEN) && sanitizeCredential(env.GDRIVE_CLIENT_ID)
    );
    const hasCookieRefresh = Boolean(cookieSession?.refreshToken && cookieSession?.clientId);
    const hasMemoryRefresh = Boolean(
      cachedRefreshCreds?.refreshToken && cachedRefreshCreds?.clientId
    );
    return new Response(
      JSON.stringify({
        ok: true,
        hasSession: hasEnvRefresh || hasCookieRefresh || hasMemoryRefresh || Boolean(cachedToken),
        hasRefreshCreds: hasEnvRefresh || hasCookieRefresh || hasMemoryRefresh,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  if (!isSameOriginMutationAllowed(request, url)) {
    return new Response(JSON.stringify({ error: "Cross-origin session mutation forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  if (request.method === "DELETE") {
    cachedToken = null;
    cachedRefreshCreds = null;
    rejectedTokens.clear();
    verifiedTokens.clear();
    if (env.GDRIVE_KV) {
      await Promise.allSettled([env.GDRIVE_KV.delete(KV_TOKEN_KEY), env.GDRIVE_KV.delete(KV_CREDS_KEY)]);
    }
    return new Response(JSON.stringify({ ok: true, cleared: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Set-Cookie": `${EDGE_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
      },
    });
  }

  if (request.method === "POST") {
    let body: any = {};
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
        status: 400,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    const accessToken = sanitizeBearerToken(body.accessToken ?? body.access_token);
    const refreshToken = sanitizeCredential(body.refreshToken ?? body.refresh_token);
    const clientId = sanitizeCredential(body.clientId ?? body.client_id);
    const clientSecret = sanitizeCredential(body.clientSecret ?? body.client_secret) || undefined;
    const backendUrl = sanitizeBackendUrl(body.backendUrl ?? body.backend_url) || undefined;
    const expiryMs = parseUtcExpiryMs(body.expiry);
    const now = Date.now();

    if (accessToken && (!expiryMs || expiryMs > now + 30_000)) {
      cachedToken = {
        accessToken,
        expiresAt: expiryMs ? Math.min(expiryMs - 60_000, now + 3000 * 1000) : now + 3000 * 1000,
      };
      markTokenVerified(accessToken);
      void persistTokenToKv(env, cachedToken);
    }

    // Merge with any existing cookie session so partial updates don't wipe refresh credentials
    const existingCookie = await readEdgeSessionFromRequest(request, env, url.origin);
    const mergedRefresh = refreshToken || existingCookie?.refreshToken || cachedRefreshCreds?.refreshToken;
    const mergedClientId = clientId || existingCookie?.clientId || cachedRefreshCreds?.clientId;
    const mergedClientSecret =
      clientSecret || existingCookie?.clientSecret || cachedRefreshCreds?.clientSecret;
    const mergedBackendUrl =
      backendUrl || existingCookie?.backendUrl || cachedRefreshCreds?.backendUrl;

    if (mergedRefresh && mergedClientId) {
      cachedRefreshCreds = {
        refreshToken: mergedRefresh,
        clientId: mergedClientId,
        clientSecret: mergedClientSecret,
        backendUrl: mergedBackendUrl,
      };
      void persistCredsToKv(env, cachedRefreshCreds);
    }

    const headers = new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });

    if ((mergedRefresh && mergedClientId) || mergedBackendUrl) {
      const sealed = await sealEdgeSession(
        {
          refreshToken: mergedRefresh,
          clientId: mergedClientId,
          clientSecret: mergedClientSecret,
          backendUrl: mergedBackendUrl,
          updatedAt: now,
        },
        env,
        url.origin
      );
      headers.set(
        "Set-Cookie",
        `${EDGE_SESSION_COOKIE}=${sealed}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${EDGE_SESSION_MAX_AGE_SECONDS}${secureFlag}`
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        hasRefreshCreds: Boolean(mergedRefresh && mergedClientId),
        hasAccessToken: Boolean(accessToken),
      }),
      { status: 200, headers }
    );
  }

  return new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers: { "Content-Type": "application/json", Allow: "GET, POST, DELETE" },
  });
}

// ── Main Google Drive Edge Streamer ─────────────────────────────────────────
async function streamGoogleDriveFile(
  fileId: string,
  explicitFileName: string | null,
  isInline: boolean,
  exportFmt: string | null,
  backendBase: string,
  explicitBackendProvided: boolean,
  env: Env,
  request: Request
): Promise<Response> {
  const startedAt = Date.now();
  const reqUrl = new URL(request.url);
  const clientRange = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  const explicitToken =
    reqUrl.searchParams.get("token") ||
    request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ||
    null;

  const baseTokenCtx: Omit<TokenResolveContext, "forceRefresh" | "rejectedToken"> = {
    backendBase,
    explicitBackendProvided,
    env,
    request,
    origin: reqUrl.origin,
    explicitToken,
  };

  try {
    let token = await getAccessToken(baseTokenCtx);

    // Check metadata cache first; for HEAD with an unverified explicit token, always validate via API
    const canTrustCachedMeta =
      request.method !== "HEAD" ||
      token === cachedToken?.accessToken ||
      isTokenRecentlyVerified(token);

    let meta: DriveFileMetadata | null = canTrustCachedMeta ? getCachedMetadata(fileId) : null;
    let metaStatus = meta ? 200 : 0;

    if (!meta) {
      let metaResult = await fetchFileMetadata(fileId, token, env, request.signal);

      if (metaResult.status === 401) {
        token = await getAccessToken({
          ...baseTokenCtx,
          forceRefresh: true,
          rejectedToken: token,
        });
        metaResult = await fetchFileMetadata(fileId, token, env, request.signal);
      }

      meta = metaResult.meta;
      metaStatus = metaResult.status;
    }

    if (metaStatus === 401) {
      return new Response(
        JSON.stringify({
          error: "Google Drive authentication expired or invalid",
          fileId,
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const fileName = explicitFileName || meta?.name || `file_${fileId}`;
    const mimeType = inferStreamMimeType(fileName, meta?.mimeType);
    const totalSize =
      meta?.size !== undefined && meta?.size !== null && meta?.size !== ""
        ? Number(meta.size)
        : null;
    const hasKnownSize = totalSize !== null && Number.isFinite(totalSize) && totalSize >= 0;
    const etag = buildStrongETag(fileId, meta);
    const lastModified = formatHttpDate(meta?.modifiedTime);
    const exportEntry = GDOC_EXPORT_FORMATS[mimeType];

    // Evaluate If-Range (RFC 9110 §13.1.5): only honor Range when If-Range matches ETag/Last-Modified
    const effectiveClientRange =
      clientRange && isIfRangeSatisfied(ifRange, etag, lastModified) ? clientRange : null;

    let parsedRange: ParsedByteRange | null = null;
    if (effectiveClientRange && hasKnownSize && !exportEntry) {
      parsedRange = parseSingleByteRange(effectiveClientRange, totalSize);
      if (parsedRange.kind === "unsatisfiable") {
        const headers = buildCommonDownloadHeaders(
          fileName,
          mimeType,
          isInline,
          etag,
          lastModified,
          true
        );
        headers.set("Content-Range", `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers });
      }
    }

    // Fast-path for HEAD requests (probing size/name/ETag/range capability by browsers & download managers)
    if (request.method === "HEAD") {
      const headHeaders = buildCommonDownloadHeaders(
        fileName,
        exportEntry ? exportEntry.mime : mimeType,
        isInline,
        etag,
        lastModified,
        !exportEntry
      );

      if (parsedRange?.kind === "valid" && hasKnownSize) {
        headHeaders.set("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
        headHeaders.set("Content-Length", String(parsedRange.end - parsedRange.start + 1));
        return new Response(null, { status: 206, headers: headHeaders });
      }

      if (hasKnownSize && !exportEntry) {
        headHeaders.set("Content-Length", String(totalSize));
      }
      return new Response(null, { status: 200, headers: headHeaders });
    }

    // Handle Google Workspace documents (Docs, Sheets, Slides) via Export API
    if (exportEntry) {
      const targetFmt = exportFmt || exportEntry.ext;
      const exportMime = exportEntry.mime;
      const exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        fileId
      )}/export?mimeType=${encodeURIComponent(exportMime)}`;
      const connectTimeoutMs = getUpstreamConnectTimeoutMs(env);

      let exportResp = await fetchWithConnectTimeout(
        exportUrl,
        { method: "GET", headers: { Authorization: `Bearer ${token}` } },
        connectTimeoutMs,
        "gdrive-export-connect",
        request.signal
      );

      if (exportResp.status === 401) {
        await exportResp.body?.cancel().catch(() => {});
        token = await getAccessToken({
          ...baseTokenCtx,
          forceRefresh: true,
          rejectedToken: token,
        });
        exportResp = await fetchWithConnectTimeout(
          exportUrl,
          { method: "GET", headers: { Authorization: `Bearer ${token}` } },
          connectTimeoutMs,
          "gdrive-export-connect",
          request.signal
        );
      }

      if (!exportResp.ok) {
        const errText = await exportResp.text().catch(() => "");
        return new Response(
          JSON.stringify({
            error: `Failed to export Google Workspace file: ${errText}`,
            status: exportResp.status,
            fileId,
          }),
          {
            status: exportResp.status,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
            },
          }
        );
      }

      const exportFileName = fileName.endsWith(`.${targetFmt}`)
        ? fileName
        : `${fileName}.${targetFmt}`;
      const exportHeaders = buildCommonDownloadHeaders(
        exportFileName,
        exportMime,
        isInline,
        etag,
        lastModified,
        false
      );
      if (exportResp.headers.has("Content-Length")) {
        exportHeaders.set("Content-Length", exportResp.headers.get("Content-Length")!);
      }

      return new Response(exportResp.body, {
        status: 200,
        headers: exportHeaders,
      });
    }

    // Build normalized upstream Range header
    const upstreamRangeHeader =
      parsedRange?.kind === "valid"
        ? `bytes=${parsedRange.start}-${parsedRange.end}`
        : effectiveClientRange;

    const { response: gdriveResp, token: activeToken } = await openGDriveMediaWithRetry(
      fileId,
      upstreamRangeHeader,
      token,
      baseTokenCtx,
      true
    );

    // Propagate 416 Range Not Satisfiable cleanly
    if (gdriveResp.status === 416) {
      await gdriveResp.body?.cancel().catch(() => {});
      const headers = buildCommonDownloadHeaders(
        fileName,
        mimeType,
        isInline,
        etag,
        lastModified,
        true
      );
      const upstreamCr = gdriveResp.headers.get("Content-Range");
      if (upstreamCr) {
        headers.set("Content-Range", upstreamCr);
      } else if (hasKnownSize) {
        headers.set("Content-Range", `bytes */${totalSize}`);
      }
      return new Response(null, { status: 416, headers });
    }

    // If Google Drive returned an error status (e.g. 404, 403), try backend stream fallback
    if (!gdriveResp.ok && gdriveResp.status !== 206) {
      const errBody = await gdriveResp.text().catch(() => "");

      const effectiveFallbackBackend =
        (explicitBackendProvided ? backendBase : null) ||
        cachedRefreshCreds?.backendUrl ||
        backendBase;
      const fallbackUrl = `${effectiveFallbackBackend.replace(/\/+$/, "")}/api/v1/drive/stream/${encodeURIComponent(fileId)}`;
      const fallbackHeaders: Record<string, string> = {};
      if (upstreamRangeHeader) fallbackHeaders["Range"] = upstreamRangeHeader;
      if (ifRange) fallbackHeaders["If-Range"] = ifRange;

      try {
        // Connect-only timeout so large fallback streams are NEVER cut off after connecting
        const backendResp = await fetchWithConnectTimeout(
          fallbackUrl,
          { method: "GET", headers: fallbackHeaders },
          DEFAULT_BACKEND_FALLBACK_CONNECT_TIMEOUT_MS,
          "backend-stream-fallback",
          request.signal
        );

        if (backendResp.ok || backendResp.status === 206) {
          const fbHeaders = new Headers(backendResp.headers);
          fbHeaders.set("Access-Control-Allow-Origin", "*");
          fbHeaders.set("Accept-Ranges", "bytes");
          fbHeaders.set("Cache-Control", "private, no-transform");
          fbHeaders.set("X-Stream-Source", "Backend-Fallback");
          if (etag && !fbHeaders.has("ETag")) fbHeaders.set("ETag", etag);
          if (lastModified && !fbHeaders.has("Last-Modified")) {
            fbHeaders.set("Last-Modified", lastModified);
          }
          return new Response(backendResp.body, {
            status: backendResp.status,
            headers: fbHeaders,
          });
        }
        await backendResp.body?.cancel().catch(() => {});
      } catch {
        // Backend offline/unreachable; fall through to return Google Drive API error
      }

      return new Response(
        JSON.stringify({
          error: `Google Drive API error (${gdriveResp.status})`,
          details: errBody.substring(0, 500),
          fileId,
        }),
        {
          status: gdriveResp.status,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    // Build accelerated edge streaming response with RFC 6266 + RFC 9110 resume headers
    const respHeaders = buildCommonDownloadHeaders(
      fileName,
      mimeType,
      isInline,
      etag,
      lastModified,
      true
    );

    // Resolve exact byte bounds for Content-Length, Content-Range, and resilient mid-stream reconnect
    let streamRangeStart: number | null = null;
    let streamRangeEnd: number | null = null;

    if (gdriveResp.status === 206) {
      const upstreamContentRange = gdriveResp.headers.get("Content-Range");
      if (upstreamContentRange) {
        respHeaders.set("Content-Range", upstreamContentRange);
        const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(upstreamContentRange.trim());
        if (crMatch) {
          streamRangeStart = Number(crMatch[1]);
          streamRangeEnd = Number(crMatch[2]);
        }
      } else if (parsedRange?.kind === "valid" && hasKnownSize) {
        streamRangeStart = parsedRange.start;
        streamRangeEnd = parsedRange.end;
        respHeaders.set("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
      }

      if (gdriveResp.headers.has("Content-Length")) {
        respHeaders.set("Content-Length", gdriveResp.headers.get("Content-Length")!);
      } else if (streamRangeStart !== null && streamRangeEnd !== null) {
        respHeaders.set("Content-Length", String(streamRangeEnd - streamRangeStart + 1));
      }
    } else {
      // Full 200 OK response
      const upstreamLen = gdriveResp.headers.get("Content-Length");
      if (upstreamLen) {
        respHeaders.set("Content-Length", upstreamLen);
        const parsedLen = Number(upstreamLen);
        if (Number.isFinite(parsedLen) && parsedLen > 0) {
          streamRangeStart = 0;
          streamRangeEnd = parsedLen - 1;
        }
      } else if (hasKnownSize) {
        respHeaders.set("Content-Length", String(totalSize));
        if (totalSize > 0) {
          streamRangeStart = 0;
          streamRangeEnd = totalSize - 1;
        }
      }
    }

    // Wrap known-length binary streams with pull-based mid-stream auto-reconnect so multi-hour
    // large downloads survive Google Drive upstream resets seamlessly without dropping the client.
    const responseBody =
      gdriveResp.body &&
      streamRangeStart !== null &&
      streamRangeEnd !== null &&
      streamRangeEnd >= streamRangeStart
        ? createResilientDriveStream({
            initialResponse: gdriveResp,
            rangeStart: streamRangeStart,
            rangeEnd: streamRangeEnd,
            fileId,
            initialToken: activeToken,
            tokenCtx: baseTokenCtx,
          })
        : gdriveResp.body;

    return new Response(responseBody, {
      status: gdriveResp.status,
      statusText: gdriveResp.statusText,
      headers: respHeaders,
    });
  } catch (err: any) {
    const elapsedMs = Date.now() - startedAt;

    if (err instanceof EdgeAuthError) {
      return new Response(
        JSON.stringify({
          error: "Edge Download Auth Expired",
          message: err.message,
          fileId,
          elapsedMs,
        }),
        {
          status: err.status,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (err instanceof EdgeTimeoutError || err?.name === "TimeoutError") {
      return new Response(
        JSON.stringify({
          error: "Edge Download Proxy Error",
          message: err?.message || "The operation timed out while connecting to upstream",
          stage: err instanceof EdgeTimeoutError ? err.stage : "upstream",
          timeoutMs: err instanceof EdgeTimeoutError ? err.timeoutMs : undefined,
          elapsedMs,
          fileId,
        }),
        {
          status: 504,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Retry-After": "5",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    return new Response(
      JSON.stringify({
        error: "Edge Download Proxy Error",
        message: err?.message || String(err),
        elapsedMs,
        fileId,
      }),
      {
        status: 502,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        },
      }
    );
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx?: unknown): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // ── CORS Preflight Handling ─────────────────────────────────────────────
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers":
            "Range, If-Range, If-None-Match, If-Modified-Since, Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    // ── Edge Session Sync Route (/api/edge/session) ─────────────────────────
    if (pathname === "/api/edge/session") {
      return handleEdgeSessionRequest(request, env, url);
    }

    const explicitBackendParam = sanitizeBackendUrl(url.searchParams.get("backend"));
    const backendBase =
      explicitBackendParam ||
      sanitizeBackendUrl(env.DEFAULT_BACKEND_URL) ||
      DEFAULT_FALLBACK_BACKEND;

    // ── Check Request Destination & Purpose ─────────────────────────────────
    const isDocNavigation =
      request.headers.get("Sec-Fetch-Dest") === "document" &&
      Boolean(request.headers.get("Accept")?.includes("text/html"));

    const explicitDownload =
      url.searchParams.has("download") ||
      url.searchParams.has("dl") ||
      url.searchParams.get("download") === "1";

    const explicitPreview =
      pathname.startsWith("/preview/") ||
      url.searchParams.has("preview") ||
      url.searchParams.has("view") ||
      url.searchParams.get("a") === "view";

    // ── Route 1: Preview SPA Routes (/preview/*) ────────────────────────────
    if (pathname.startsWith("/preview/")) {
      return env.ASSETS.fetch(request);
    }

    // ── Route 2: File Route (/file/:fileId or /file/:fileId/:fileName) ──────
    const fileMatch = pathname.match(/^\/file\/([^/]+)(?:\/(.*))?$/);
    if (fileMatch) {
      if ((isDocNavigation || explicitPreview) && !explicitDownload) {
        return env.ASSETS.fetch(request);
      }

      const fileId = fileMatch[1];
      const fileName = fileMatch[2] ? decodeURIComponent(fileMatch[2]) : null;
      const isInline = url.searchParams.get("inline") === "true";
      const exportFmt = url.searchParams.get("fmt");

      return streamGoogleDriveFile(
        fileId,
        fileName,
        isInline,
        exportFmt,
        backendBase,
        Boolean(explicitBackendParam),
        env,
        request
      );
    }

    // ── Route 3: /download.aspx or /proxy/download or /proxy/stream ─────────
    const isDownloadAspx = pathname === "/download.aspx";
    const isProxyDownload = pathname === "/proxy/download";
    const isProxyStream =
      pathname.startsWith("/proxy/stream/") || pathname.startsWith("/api/proxy/stream/");

    if (isDownloadAspx || isProxyDownload || isProxyStream) {
      let fileId = url.searchParams.get("id") || url.searchParams.get("file");
      if (!fileId && isProxyStream) {
        fileId = pathname.split("/").pop() || null;
      }

      if (!fileId) {
        return new Response(
          JSON.stringify({ error: "Missing 'id' or 'file' query parameter." }),
          {
            status: 400,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
            },
          }
        );
      }

      const explicitName = url.searchParams.get("name");
      const isInline = url.searchParams.get("inline") === "true" || isProxyStream;
      const exportFmt = url.searchParams.get("fmt");

      return streamGoogleDriveFile(
        fileId,
        explicitName,
        isInline,
        exportFmt,
        backendBase,
        Boolean(explicitBackendParam),
        env,
        request
      );
    }

    // ── Default: Serve Single Page Application (SPA) Static Assets ──────────
    return env.ASSETS.fetch(request);
  },
};
