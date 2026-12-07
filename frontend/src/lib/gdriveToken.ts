/**
 * Pure utility helpers for sanitizing and validating Google Drive OAuth tokens & expiry timestamps.
 * Kept dependency-free so both appStore and gdriveDirect can import without circular references.
 */

/**
 * Normalize a raw Google OAuth access token string:
 * - Trims whitespace
 * - Removes accidental surrounding quotes ("..." or '...')
 * - Strips accidental leading "Bearer " prefix(es)
 * - Rejects empty strings or tokens containing internal whitespace/newlines
 */
export function sanitizeAccessToken(raw?: string | null): string | null {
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
  if (!value || /^bearer$/i.test(value) || /\s/.test(value)) {
    return null;
  }
  return value;
}

/**
 * Normalize an OAuth credential field (refresh token, client ID, client secret).
 */
export function sanitizeCredentialValue(raw?: string | null): string | null {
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

/**
 * Parse a Google OAuth expiry timestamp into epoch milliseconds (UTC-safe).
 * Python's google-auth `creds.expiry.isoformat()` emits naive UTC strings like
 * `"2026-12-07T03:00:00.123456"` (without a `"Z"` suffix), which JS `new Date()`
 * would otherwise interpret in local time.
 */
export function parseTokenExpiry(raw?: string | number | null): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) && asNum > 0 ? asNum : null;
  }

  let normalized = trimmed;
  // Naive ISO-8601 datetime (no trailing Z or explicit ±HH:MM offset) -> treat as UTC
  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized) &&
    !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)
  ) {
    normalized = `${normalized}Z`;
  }

  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Detect whether an error represents a Google Drive 401 authentication failure.
 */
export function isGDriveAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as {
    status?: number;
    response?: { status?: number; data?: { detail?: string } };
    message?: string;
  };
  if (anyErr.status === 401 || anyErr.response?.status === 401) {
    return true;
  }
  const msg = String(anyErr.response?.data?.detail || anyErr.message || "").toLowerCase();
  return (
    msg.includes("invalid authentication credentials") ||
    msg.includes("expected oauth 2 access token") ||
    msg.includes("authorization expired") ||
    msg.includes("authentication expired") ||
    msg.includes("not authenticated") ||
    msg.includes("invalid credentials") ||
    msg.includes("unauthenticated")
  );
}
