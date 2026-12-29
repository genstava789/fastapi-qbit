import { useAppStore } from "@/stores/appStore";
import {
  parseTokenExpiry,
  sanitizeAccessToken,
  sanitizeCredentialValue,
} from "@/lib/gdriveToken";
import type {
  DriveBreadcrumb,
  DriveFileItem,
  DriveListResponse,
  DriveStorageQuota,
} from "@/types";

const GDRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

export const DEFAULT_GDRIVE_CLIENT_ID =
  typeof __GDRIVE_DEFAULT_CLIENT_ID__ !== "undefined" && __GDRIVE_DEFAULT_CLIENT_ID__
    ? __GDRIVE_DEFAULT_CLIENT_ID__
    : "";
export const DEFAULT_GDRIVE_CLIENT_SECRET =
  typeof __GDRIVE_DEFAULT_CLIENT_SECRET__ !== "undefined" && __GDRIVE_DEFAULT_CLIENT_SECRET__
    ? __GDRIVE_DEFAULT_CLIENT_SECRET__
    : "";

// In-memory cache for folder names and parent associations to avoid redundant roundtrips
const folderNameCache = new Map<string, { id: string; name: string; parentId?: string | null }>();
folderNameCache.set("root", { id: "root", name: "My Drive", parentId: null });

// Workspace documents export formats
const WORKSPACE_EXPORT_FORMATS: Record<string, { mime: string; ext: string }> = {
  "application/vnd.google-apps.document": {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ext: "docx",
  },
  "application/vnd.google-apps.spreadsheet": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ext: "xlsx",
  },
  "application/vnd.google-apps.presentation": {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ext: "pptx",
  },
  "application/vnd.google-apps.drawing": {
    mime: "image/png",
    ext: "png",
  },
};

/**
 * Custom error class for Google Drive API interactions
 */
export class GDriveApiError extends Error {
  status: number;
  details?: any;
  constructor(message: string, status = 500, details?: any) {
    super(message);
    this.name = "GDriveApiError";
    this.status = status;
    this.details = details;
  }
}

// Track tokens already rejected with 401 by Google Drive in this session so we never
// loop forever on a stale token re-fetched from an unrefreshed backend cache.
const rejectedTokens = new Set<string>();
const MAX_REJECTED_TOKENS = 50;

// Deduplicate concurrent token refreshes across simultaneous Drive queries.
let inFlightRefresh: Promise<string> | null = null;

function markTokenRejected(token?: string | null): void {
  const clean = sanitizeAccessToken(token);
  if (!clean) return;
  if (rejectedTokens.size >= MAX_REJECTED_TOKENS) {
    const oldest = rejectedTokens.values().next().value;
    if (oldest) rejectedTokens.delete(oldest);
  }
  rejectedTokens.add(clean);
}

/**
 * Clear the in-memory set of 401-rejected access tokens (used on fresh sign-in / logout / tests).
 */
export function clearRejectedGDriveTokens(): void {
  rejectedTokens.clear();
}

function invalidateStoredAccessToken(clearRefreshToken = false): void {
  const store = useAppStore.getState();
  const updates: { accessToken: null; expiry: null; refreshToken?: null } = {
    accessToken: null,
    expiry: null,
  };
  if (clearRefreshToken) {
    updates.refreshToken = null;
  }
  if (
    store.gdriveAccessToken !== null ||
    store.gdriveTokenExpiry !== null ||
    (clearRefreshToken && store.gdriveRefreshToken !== null)
  ) {
    store.setGDriveTokens(updates);
  }
}

/**
 * Synchronize Google Drive OAuth session to the same-origin Cloudflare Worker (/api/edge/session)
 * so the Worker seals refresh credentials into an AES-256-GCM HttpOnly cookie & isolate cache.
 * This allows paused large downloads to resume seamlessly hours later even after Worker cold-start
 * or when the VPS backend is offline.
 */
export async function syncSessionToEdgeWorker(overrides?: {
  accessToken?: string | null;
  refreshToken?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  expiry?: number | null;
  backendUrl?: string | null;
}): Promise<boolean> {
  try {
    const store = useAppStore.getState();
    const accessToken =
      sanitizeAccessToken(overrides?.accessToken ?? store.gdriveAccessToken) || undefined;
    const refreshToken =
      sanitizeCredentialValue(overrides?.refreshToken ?? store.gdriveRefreshToken) || undefined;
    const clientId =
      sanitizeCredentialValue(
        overrides?.clientId ?? store.gdriveClientId ?? DEFAULT_GDRIVE_CLIENT_ID
      ) || undefined;
    const clientSecret =
      sanitizeCredentialValue(
        overrides?.clientSecret ?? store.gdriveClientSecret ?? DEFAULT_GDRIVE_CLIENT_SECRET
      ) || undefined;
    const expiry = parseTokenExpiry(overrides?.expiry ?? store.gdriveTokenExpiry);
    const activeInstance =
      store.instances.find((i) => i.id === store.activeInstanceId) || store.instances[0];
    const backendUrl =
      sanitizeCredentialValue(overrides?.backendUrl ?? activeInstance?.url) || undefined;

    if (!accessToken && !(refreshToken && clientId)) {
      return false;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const res = await fetch("/api/edge/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      signal: controller.signal,
      body: JSON.stringify({
        accessToken,
        refreshToken,
        clientId,
        clientSecret,
        expiry: expiry ? new Date(expiry).toISOString() : undefined,
        backendUrl,
      }),
    }).finally(() => clearTimeout(timeoutId));

    return Boolean(res.ok && res.headers?.get("Content-Type")?.includes("application/json"));
  } catch {
    // Non-fatal: e.g. local Vite dev without Cloudflare Worker
    return false;
  }
}

/**
 * Clear the same-origin Cloudflare Worker Edge session cookie & memory cache on logout.
 */
export async function clearEdgeWorkerSession(): Promise<void> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);
    await fetch("/api/edge/session", {
      method: "DELETE",
      credentials: "same-origin",
      signal: controller.signal,
    }).finally(() => clearTimeout(timeoutId));
  } catch {
    // Non-fatal when Worker isn't mounted (local Vite dev)
  }
}

/**
 * Synchronize Google Drive OAuth tokens to active backend so server-side operations
 * (e.g. Copy to Local Server) have access without prompting for auth again.
 */
export async function syncTokenToBackend(
  accessToken: string,
  refreshToken?: string,
  clientId?: string,
  clientSecret?: string,
  expiryMs?: number | null
): Promise<void> {
  const cleanToken = sanitizeAccessToken(accessToken);
  if (!cleanToken) return;
  const store = useAppStore.getState();
  const resolvedExpiry = parseTokenExpiry(expiryMs ?? store.gdriveTokenExpiry);

  // Also keep same-origin Cloudflare Edge Worker session synchronized for resilient long-pause resume
  void syncSessionToEdgeWorker({
    accessToken: cleanToken,
    refreshToken,
    clientId,
    clientSecret,
    expiry: resolvedExpiry,
  });

  try {
    const activeInstance = store.instances.find((i) => i.id === store.activeInstanceId) || store.instances[0];
    if (!activeInstance?.url) return;
    const url = `${activeInstance.url.replace(/\/+$/, "")}${activeInstance.apiPrefix || "/api/v1"}/drive/sync-token`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        access_token: cleanToken,
        refresh_token:
          sanitizeCredentialValue(refreshToken) ||
          sanitizeCredentialValue(store.gdriveRefreshToken) ||
          undefined,
        client_id:
          sanitizeCredentialValue(clientId) ||
          sanitizeCredentialValue(store.gdriveClientId) ||
          sanitizeCredentialValue(DEFAULT_GDRIVE_CLIENT_ID) ||
          undefined,
        client_secret:
          sanitizeCredentialValue(clientSecret) ||
          sanitizeCredentialValue(store.gdriveClientSecret) ||
          sanitizeCredentialValue(DEFAULT_GDRIVE_CLIENT_SECRET) ||
          undefined,
        expiry: resolvedExpiry ? new Date(resolvedExpiry).toISOString() : undefined,
      }),
    }).finally(() => clearTimeout(timeoutId));
  } catch (err) {
    console.debug("Backend token sync skipped or failed:", err);
  }
}

type DirectOAuthRefreshResult =
  | { ok: true; accessToken: string; expiry: number }
  | { ok: false; errorCode?: string; errorDescription?: string; status?: number };

async function requestDirectOAuthRefresh(
  refreshToken: string,
  clientId: string,
  clientSecret?: string | null
): Promise<DirectOAuthRefreshResult> {
  try {
    const params = new URLSearchParams({
      client_id: clientId,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });
    if (clientSecret) {
      params.append("client_secret", clientSecret);
    }

    const res = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });

    if (res.ok) {
      const tokenData = await res.json();
      const freshToken = sanitizeAccessToken(tokenData.access_token);
      if (freshToken) {
        const now = Date.now();
        const expiresIn = Number(tokenData.expires_in || 3600);
        const newExpiry = now + Math.max(60, expiresIn - 120) * 1000;
        rejectedTokens.delete(freshToken);
        const store = useAppStore.getState();
        store.setGDriveTokens({
          accessToken: freshToken,
          refreshToken,
          clientId,
          clientSecret: clientSecret || undefined,
          expiry: newExpiry,
        });
        void syncTokenToBackend(
          freshToken,
          refreshToken,
          clientId,
          clientSecret || undefined,
          newExpiry
        );
        return { ok: true, accessToken: freshToken, expiry: newExpiry };
      }
      return { ok: false, errorCode: "missing_access_token", status: res.status };
    }

    const errData = await res.json().catch(() => ({}));
    return {
      ok: false,
      errorCode: errData?.error,
      errorDescription: errData?.error_description,
      status: res.status,
    };
  } catch (e) {
    console.warn("Direct OAuth refresh failed, trying backend fallback:", e);
    return { ok: false, errorCode: "network_error" };
  }
}

async function resolveFreshAccessToken(
  forceRefresh: boolean,
  currentToken: string | null,
  expiry: number | null
): Promise<string> {
  const store = useAppStore.getState();
  const now = Date.now();
  const refreshToken = sanitizeCredentialValue(store.gdriveRefreshToken);
  const clientId = sanitizeCredentialValue(store.gdriveClientId || DEFAULT_GDRIVE_CLIENT_ID);
  const clientSecret = sanitizeCredentialValue(
    store.gdriveClientSecret || DEFAULT_GDRIVE_CLIENT_SECRET
  );

  let directRefreshInvalidGrant = false;
  let triedDirectRefreshKey: string | null = null;

  // 2. Direct client-side refresh via Google OAuth endpoint if refresh token is available
  if (refreshToken && clientId) {
    triedDirectRefreshKey = `${refreshToken}:${clientId}:${clientSecret || ""}`;
    const directRes = await requestDirectOAuthRefresh(refreshToken, clientId, clientSecret);
    if (directRes.ok) {
      return directRes.accessToken;
    }
    if (directRes.errorCode === "invalid_grant") {
      directRefreshInvalidGrant = true;
    }
    console.warn("Direct OAuth refresh failed, trying backend fallback:", directRes);
  }

  // 3. Fallback: Check if backend holds active token / OAuth credentials and sync to frontend
  const activeInstance =
    store.instances.find((i) => i.id === store.activeInstanceId) || store.instances[0];
  if (activeInstance?.url) {
    try {
      const querySuffix = forceRefresh ? "?force_refresh=true" : "";
      const backendUrl = `${activeInstance.url.replace(/\/+$/, "")}${activeInstance.apiPrefix || "/api/v1"}/drive/token${querySuffix}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      const backendRes = await fetch(backendUrl, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeoutId));

      if (backendRes.ok) {
        const data = await backendRes.json();
        const backendToken = sanitizeAccessToken(data.access_token);
        const backendRefresh = sanitizeCredentialValue(data.refresh_token);
        const backendClientId = sanitizeCredentialValue(data.client_id);
        const backendClientSecret = sanitizeCredentialValue(data.client_secret);
        const backendExpiry = parseTokenExpiry(data.expiry);

        const effRefresh = backendRefresh || (directRefreshInvalidGrant ? null : refreshToken);
        const effClientId = backendClientId || clientId;
        const effClientSecret = backendClientSecret || clientSecret;

        // Always persist newly learned client/refresh credentials from backend
        if (backendRefresh || backendClientId || backendClientSecret) {
          store.setGDriveTokens({
            refreshToken: effRefresh ?? undefined,
            clientId: effClientId ?? undefined,
            clientSecret: effClientSecret ?? undefined,
          });
        }

        const isBackendTokenRejected =
          !backendToken ||
          rejectedTokens.has(backendToken) ||
          (forceRefresh && currentToken !== null && backendToken === currentToken);
        const isBackendTokenExpired =
          backendExpiry !== null && backendExpiry <= now + 30000;

        if (backendToken && !isBackendTokenRejected && !isBackendTokenExpired) {
          const expTime = backendExpiry ?? now + 3500 * 1000;
          store.setGDriveTokens({
            accessToken: backendToken,
            refreshToken: effRefresh ?? undefined,
            clientId: effClientId ?? undefined,
            clientSecret: effClientSecret ?? undefined,
            expiry: expTime,
          });
          void syncSessionToEdgeWorker({
            accessToken: backendToken,
            refreshToken: effRefresh,
            clientId: effClientId,
            clientSecret: effClientSecret,
            expiry: expTime,
            backendUrl: activeInstance.url,
          });
          return backendToken;
        }

        // Self-healing: if backend returned a stale/expired/rejected access token alongside
        // refresh credentials we haven't tried yet (e.g. client_secret or newer refresh_token),
        // refresh directly against Google OAuth right now.
        if (effRefresh && effClientId) {
          const newKey = `${effRefresh}:${effClientId}:${effClientSecret || ""}`;
          if (newKey !== triedDirectRefreshKey) {
            const retryDirect = await requestDirectOAuthRefresh(
              effRefresh,
              effClientId,
              effClientSecret
            );
            if (retryDirect.ok) {
              return retryDirect.accessToken;
            }
            if (retryDirect.errorCode === "invalid_grant") {
              directRefreshInvalidGrant = true;
            }
          }
        }
      }
    } catch {
      // Backend unreachable or token not on backend
    }
  }

  // 4. Last resort ONLY if token is not rejected and not already expired (within 60s buffer)
  if (
    !forceRefresh &&
    currentToken &&
    !rejectedTokens.has(currentToken) &&
    (expiry === null || expiry > now)
  ) {
    return currentToken;
  }

  // Clear dead credentials so auth state transitions cleanly to disconnected/reconnect
  invalidateStoredAccessToken(directRefreshInvalidGrant);

  throw new GDriveApiError(
    "Google Drive authentication expired or credentials are invalid. Please reconnect your Google Drive account.",
    401
  );
}

/**
 * Retrieve a valid Google Drive access token directly in the browser.
 * Auto-refreshes if refresh token and credentials exist.
 * Optionally synchronizes once from the backend if frontend state is uninitialized.
 */
export async function getValidAccessToken(
  forceRefresh = false,
  rejectedToken?: string | null
): Promise<string> {
  if (rejectedToken) {
    markTokenRejected(rejectedToken);
  }

  const store = useAppStore.getState();
  const now = Date.now();

  const currentToken = sanitizeAccessToken(store.gdriveAccessToken);
  const expiry = parseTokenExpiry(store.gdriveTokenExpiry);

  // 1. Return cached access token if still fresh (more than 60s remaining) and not rejected
  if (
    !forceRefresh &&
    currentToken &&
    !rejectedTokens.has(currentToken) &&
    (!expiry || expiry > now + 60000)
  ) {
    return currentToken;
  }

  if (inFlightRefresh) {
    const sharedToken = await inFlightRefresh;
    if (!rejectedTokens.has(sharedToken)) {
      return sharedToken;
    }
  }

  const refreshPromise = resolveFreshAccessToken(forceRefresh, currentToken, expiry);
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
 * Execute an authenticated fetch to Google Drive API with automatic 401 refresh & retry
 */
async function fetchGDriveApi<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  let token = await getValidAccessToken();

  const url = endpoint.startsWith("http") ? endpoint : `${GDRIVE_API_BASE}${endpoint}`;
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }

  let res = await fetch(url, { ...options, headers });

  // If 401 Unauthorized, mark token rejected, refresh, and retry (up to 2 times in case
  // the first fallback synced a stale token along with valid refresh credentials).
  for (let attempt = 0; attempt < 2 && res.status === 401; attempt++) {
    markTokenRejected(token);
    try {
      const nextToken = await getValidAccessToken(true, token);
      if (!nextToken || nextToken === token) {
        break;
      }
      token = nextToken;
      headers.set("Authorization", `Bearer ${token}`);
      res = await fetch(url, { ...options, headers });
    } catch (refreshErr) {
      if (refreshErr instanceof GDriveApiError) {
        throw refreshErr;
      }
      throw new GDriveApiError(
        "Google Drive authorization expired or invalid. Please reconnect your account.",
        401,
        refreshErr
      );
    }
  }

  if (res.status === 401) {
    markTokenRejected(token);
    invalidateStoredAccessToken();
    const errorBody = await res.json().catch(() => ({}));
    throw new GDriveApiError(
      "Google Drive authorization expired or invalid. Please reconnect your account.",
      401,
      errorBody
    );
  }

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    const message =
      errorBody?.error?.message ||
      errorBody?.detail ||
      `Google Drive API error (${res.status}): ${res.statusText}`;
    throw new GDriveApiError(message, res.status, errorBody);
  }

  if (res.status === 204) {
    return undefined as unknown as T;
  }

  return res.json() as Promise<T>;
}

/**
 * List files and folders directly from Google Drive API v3
 */
export async function directListFiles(
  folderId = "root",
  pageToken?: string,
  searchQuery?: string
): Promise<DriveListResponse> {
  const isRoot = !folderId || folderId === "root";
  const effectiveFolderId = isRoot ? "root" : folderId;

  let q: string;
  if (searchQuery && searchQuery.trim()) {
    const escaped = searchQuery.trim().replace(/'/g, "\\'");
    q = `name contains '${escaped}' and trashed = false`;
  } else {
    q = `'${effectiveFolderId}' in parents and trashed = false`;
  }

  const params = new URLSearchParams({
    q,
    pageSize: "100",
    fields:
      "nextPageToken, files(id, name, mimeType, size, modifiedTime, createdTime, starred, parents, webViewLink, webContentLink, iconLink, thumbnailLink)",
    orderBy: "folder,name",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });

  if (pageToken) {
    params.set("pageToken", pageToken);
  }

  const data = await fetchGDriveApi<{
    files?: any[];
    nextPageToken?: string;
  }>(`/files?${params.toString()}`);

  const rawFiles = data.files || [];

  // Populate cache with items discovered in this listing
  for (const item of rawFiles) {
    if (item.mimeType === "application/vnd.google-apps.folder") {
      folderNameCache.set(item.id, {
        id: item.id,
        name: item.name,
        parentId: item.parents?.[0] || null,
      });
    }
  }

  // Format file items
  const files: DriveFileItem[] = rawFiles.map((f) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    size: f.size !== undefined ? Number(f.size) : null,
    modifiedTime: f.modifiedTime || null,
    parents: f.parents || null,
    parentId: f.parents?.[0] || null,
    webViewLink: f.webViewLink || null,
    webContentLink: f.webContentLink || null,
    iconLink: f.iconLink || null,
    thumbnailLink: f.thumbnailLink || null,
  }));

  // Build breadcrumbs directly
  let breadcrumbs: DriveBreadcrumb[] = [];
  let currentFolderName = "My Drive";
  let parentId: string | null = null;

  if (!isRoot) {
    breadcrumbs = await directGetFolderPath(effectiveFolderId);
    if (breadcrumbs.length > 0) {
      currentFolderName = breadcrumbs[breadcrumbs.length - 1].name;
      parentId = breadcrumbs.length >= 2 ? breadcrumbs[breadcrumbs.length - 2].id : "root";
    }
  }

  return {
    files,
    nextPageToken: data.nextPageToken || null,
    currentFolderId: effectiveFolderId,
    currentFolderName,
    parentId,
    breadcrumbs,
  };
}

/**
 * Build folder breadcrumbs directly from Google Drive API
 */
export async function directGetFolderPath(folderId: string): Promise<DriveBreadcrumb[]> {
  if (!folderId || folderId === "root") {
    return [{ id: "root", name: "My Drive" }];
  }

  const crumbs: DriveBreadcrumb[] = [];
  let currentId: string | null = folderId;
  const visited = new Set<string>();

  while (currentId && currentId !== "root" && !visited.has(currentId)) {
    visited.add(currentId);

    // Check memory cache first
    let cached = folderNameCache.get(currentId);
    if (!cached) {
      try {
        const item: { id: string; name: string; parents?: string[] } =
          await fetchGDriveApi<{ id: string; name: string; parents?: string[] }>(
            `/files/${encodeURIComponent(currentId)}?fields=id,name,parents&supportsAllDrives=true`
          );
        cached = {
          id: item.id,
          name: item.name,
          parentId: item.parents?.[0] || null,
        };
        folderNameCache.set(item.id, cached);
      } catch (err) {
        console.warn(`Could not resolve folder parent ${currentId}:`, err);
        break;
      }
    }

    crumbs.unshift({ id: cached.id, name: cached.name });
    currentId = cached.parentId || null;
  }

  // Prepend root if not already present
  if (crumbs.length === 0 || crumbs[0].id !== "root") {
    crumbs.unshift({ id: "root", name: "My Drive" });
  }

  return crumbs;
}

/**
 * Fetch metadata for a specific file directly
 */
export async function directGetFileMeta(fileId: string): Promise<DriveFileItem> {
  const item = await fetchGDriveApi<any>(
    `/files/${encodeURIComponent(
      fileId
    )}?fields=id,name,mimeType,size,modifiedTime,createdTime,starred,parents,webViewLink,webContentLink,iconLink,thumbnailLink&supportsAllDrives=true`
  );

  return {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size !== undefined ? Number(item.size) : null,
    modifiedTime: item.modifiedTime || null,
    parents: item.parents || null,
    parentId: item.parents?.[0] || null,
    webViewLink: item.webViewLink || null,
    webContentLink: item.webContentLink || null,
    iconLink: item.iconLink || null,
    thumbnailLink: item.thumbnailLink || null,
  };
}

/**
 * Create a new folder directly in Google Drive
 */
export async function directCreateFolder(
  name: string,
  parentId?: string
): Promise<DriveFileItem> {
  const effectiveParent = parentId && parentId !== "root" ? parentId : "root";
  const item = await fetchGDriveApi<any>("/files?supportsAllDrives=true", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: [effectiveParent],
    }),
  });

  const created: DriveFileItem = {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    size: null,
    modifiedTime: new Date().toISOString(),
    parents: [effectiveParent],
  };

  folderNameCache.set(created.id, {
    id: created.id,
    name: created.name,
    parentId: effectiveParent,
  });

  return created;
}

/**
 * Rename a file or folder directly in Google Drive
 */
export async function directRenameFile(
  fileId: string,
  newName: string
): Promise<DriveFileItem> {
  const item = await fetchGDriveApi<any>(
    `/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName }),
    }
  );

  if (folderNameCache.has(fileId)) {
    const existing = folderNameCache.get(fileId)!;
    folderNameCache.set(fileId, { ...existing, name: newName });
  }

  return {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size !== undefined ? Number(item.size) : null,
    modifiedTime: item.modifiedTime || new Date().toISOString(),
    parents: item.parents || null,
  };
}

/**
 * Delete a file or folder directly in Google Drive (moves to trash)
 */
export async function directDeleteFile(
  fileId: string,
  permanent = false
): Promise<{ success: boolean; file_id: string }> {
  if (permanent) {
    await fetchGDriveApi(`/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
      method: "DELETE",
    });
  } else {
    await fetchGDriveApi(`/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: true }),
    });
  }

  folderNameCache.delete(fileId);
  return { success: true, file_id: fileId };
}

/**
 * Batch delete multiple files directly from Google Drive
 */
export async function directBatchDeleteFiles(
  fileIds: string[]
): Promise<{ success: boolean; deleted: string[]; errors: any[] }> {
  const deleted: string[] = [];
  const errors: any[] = [];

  const results = await Promise.allSettled(
    fileIds.map((id) => directDeleteFile(id))
  );

  results.forEach((res, index) => {
    const id = fileIds[index];
    if (res.status === "fulfilled") {
      deleted.push(id);
    } else {
      errors.push({ file_id: id, error: res.reason?.message || "Failed to delete" });
    }
  });

  return { success: errors.length === 0, deleted, errors };
}

/**
 * Fetch Google Drive storage quota and user identity directly
 */
export async function directGetStorageQuota(): Promise<DriveStorageQuota> {
  const data = await fetchGDriveApi<{
    storageQuota?: {
      limit?: string | number;
      usage?: string | number;
      usageInDrive?: string | number;
      usageInTrash?: string | number;
    };
    user?: {
      displayName?: string;
      emailAddress?: string;
      photoLink?: string;
    };
  }>("/about?fields=storageQuota,user");

  const q = data.storageQuota || {};
  const u = data.user || {};

  return {
    limit: Number(q.limit || 0),
    usage: Number(q.usage || 0),
    usageInDrive: Number(q.usageInDrive || 0),
    usageInTrash: Number(q.usageInTrash || 0),
    user_email: u.emailAddress || null,
    user_name: u.displayName || null,
    user_photo: u.photoLink || null,
  };
}

/**
 * Empty trash directly in Google Drive
 */
export async function directEmptyTrash(): Promise<{ success: boolean; message: string }> {
  await fetchGDriveApi("/files/trash", { method: "DELETE" });
  return { success: true, message: "Google Drive trash emptied" };
}

/**
 * Download a file directly from Google Drive API to user's device.
 * Supports automatic Range-based resumption & token refresh if the stream disconnects mid-transfer.
 */
export async function directDownloadFile(
  fileId: string,
  fileName: string,
  mimeType = "",
  onProgress?: (p: { percent: number; loaded: number; speed?: string }) => void
): Promise<void> {
  let token = await getValidAccessToken();

  let exportExt = "";
  const exportEntry = WORKSPACE_EXPORT_FORMATS[mimeType];
  const buildDownloadUrl = () => {
    if (exportEntry) {
      exportExt = `.${exportEntry.ext}`;
      return `${GDRIVE_API_BASE}/files/${encodeURIComponent(
        fileId
      )}/export?mimeType=${encodeURIComponent(exportEntry.mime)}`;
    }
    return `${GDRIVE_API_BASE}/files/${encodeURIComponent(
      fileId
    )}?alt=media&supportsAllDrives=true`;
  };

  const downloadUrl = buildDownloadUrl();
  const openFetch = async (rangeStart?: number) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (rangeStart !== undefined && rangeStart > 0) {
      headers["Range"] = `bytes=${rangeStart}-`;
    }
    let res = await fetch(downloadUrl, { headers });
    if (res.status === 401) {
      markTokenRejected(token);
      token = await getValidAccessToken(true, token);
      headers["Authorization"] = `Bearer ${token}`;
      res = await fetch(downloadUrl, { headers });
    }
    if (res.status === 401) {
      markTokenRejected(token);
      invalidateStoredAccessToken();
      throw new GDriveApiError(
        "Google Drive authorization expired or invalid. Please reconnect your account.",
        401
      );
    }
    return res;
  };

  let response = await openFetch();

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new GDriveApiError(
      `Download failed (${response.status}): ${errText || response.statusText}`,
      response.status
    );
  }

  const contentLength = response.headers.get("Content-Length");
  const total = contentLength ? parseInt(contentLength, 10) : 0;
  let reader = response.body?.getReader();

  let blob: Blob;

  if (reader && total > 0 && !exportEntry) {
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    const startTime = Date.now();
    const maxResumeAttempts = 5;
    let resumeAttempts = 0;

    while (loaded < total) {
      try {
        const { done, value } = await reader.read();
        if (!done && value) {
          chunks.push(value);
          loaded += value.length;

          if (onProgress) {
            const elapsed = (Date.now() - startTime) / 1000;
            const speed = elapsed > 0 ? loaded / elapsed : 0;
            const speedStr =
              speed > 1048576
                ? `${(speed / 1048576).toFixed(1)} MB/s`
                : `${(speed / 1024).toFixed(0)} KB/s`;

            onProgress({
              percent: Math.min(100, Math.round((loaded / total) * 100)),
              loaded,
              speed: speedStr,
            });
          }
          continue;
        }

        // Stream closed cleanly
        if (loaded >= total) break;

        // Premature EOF -> attempt Range resume
        throw new Error(`Stream ended prematurely at ${loaded}/${total} bytes`);
      } catch (streamErr) {
        if (resumeAttempts >= maxResumeAttempts) {
          throw streamErr;
        }
        resumeAttempts++;
        await new Promise((r) => setTimeout(r, Math.min(1000 * resumeAttempts, 5000)));

        const resumed = await openFetch(loaded);
        if (resumed.status !== 206 || !resumed.body) {
          throw streamErr;
        }
        reader = resumed.body.getReader();
      }
    }

    blob = new Blob(chunks as BlobPart[]);
  } else {
    blob = await response.blob();
  }

  const resolvedName = exportExt && !fileName.endsWith(exportExt) ? `${fileName}${exportExt}` : fileName;
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = resolvedName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
}

/**
 * Direct Google OAuth authorization code exchange
 */
export async function directExchangeAuthCode(
  code: string,
  redirectUri: string
): Promise<{ success: boolean; message: string }> {
  const store = useAppStore.getState();
  const clientId = store.gdriveClientId || DEFAULT_GDRIVE_CLIENT_ID;
  const clientSecret = store.gdriveClientSecret || DEFAULT_GDRIVE_CLIENT_SECRET;

  if (clientId && clientSecret) {
    try {
      const params = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      });

      const res = await fetch(OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });

      if (res.ok) {
        const data = await res.json();
        const freshToken = sanitizeAccessToken(data.access_token);
        if (!freshToken) {
          throw new Error("Google OAuth did not return a valid access token.");
        }
        const expiresIn = Number(data.expires_in || 3600);
        const expiryMs = Date.now() + Math.max(60, expiresIn - 120) * 1000;
        clearRejectedGDriveTokens();
        store.setGDriveTokens({
          accessToken: freshToken,
          refreshToken: data.refresh_token,
          expiry: expiryMs,
        });
        void syncTokenToBackend(
          freshToken,
          data.refresh_token,
          clientId,
          clientSecret,
          expiryMs
        );
        return { success: true, message: "Google Drive authenticated successfully." };
      }
      const errData = await res.json().catch(() => ({}));
      console.warn("Direct code exchange rejected by Google, trying backend fallback:", errData);
    } catch (e) {
      console.warn("Direct code exchange failed, falling back to backend:", e);
    }
  }

  // Fallback to active backend if client secret is hosted there
  const activeInstance = store.instances.find((i) => i.id === store.activeInstanceId) || store.instances[0];
  if (activeInstance?.url) {
    const backendUrl = `${activeInstance.url.replace(/\/+$/, "")}${activeInstance.apiPrefix || "/api/v1"}/drive/auth/callback`;
    const res = await fetch(backendUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, redirect_uri: redirectUri }),
    });
    if (res.ok) {
      clearRejectedGDriveTokens();
      // Auto-sync token to frontend storage
      await getValidAccessToken(true).catch(() => {});
      return { success: true, message: "Google Drive authenticated successfully." };
    }
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to exchange authorization code.");
  }

  throw new Error("Missing Google OAuth Client ID & Secret for direct authentication.");
}

/**
 * Generate Google OAuth authorization URL
 */
export function directGetAuthUrl(redirectUri?: string): string {
  const store = useAppStore.getState();
  const clientId = sanitizeCredentialValue(
    store.gdriveClientId || DEFAULT_GDRIVE_CLIENT_ID
  ) || "";

  const effectiveRedirect =
    redirectUri || (typeof window !== "undefined" ? `${window.location.origin}/drive` : "http://localhost:5173/drive");

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: effectiveRedirect,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/drive",
    access_type: "offline",
    prompt: "consent",
  });

  return `https://accounts.google.com/o/oauth2/auth?${params.toString()}`;
}

/**
 * Resolve Google OAuth authorization URL, falling back to the active backend
 * when frontend build does not include a Google OAuth Client ID.
 */
export async function resolveDriveAuthUrl(
  redirectUri?: string,
  defaultClientId = DEFAULT_GDRIVE_CLIENT_ID
): Promise<string> {
  const store = useAppStore.getState();
  const clientId = sanitizeCredentialValue(store.gdriveClientId || defaultClientId);
  const effectiveRedirect =
    redirectUri ||
    (typeof window !== "undefined" ? `${window.location.origin}/drive` : "http://localhost:5173/drive");

  if (clientId) {
    return directGetAuthUrl(effectiveRedirect);
  }

  const activeInstance =
    store.instances.find((i) => i.id === store.activeInstanceId) || store.instances[0];
  if (activeInstance?.url) {
    const params = new URLSearchParams({ redirect_uri: effectiveRedirect });
    const backendUrl = `${activeInstance.url.replace(/\/+$/, "")}${activeInstance.apiPrefix || "/api/v1"}/drive/auth/url?${params.toString()}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(backendUrl, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeoutId));
      if (res.ok) {
        const data = await res.json();
        const url = data.auth_url || data.url;
        if (url) {
          try {
            const parsed = new URL(url);
            const discoveredClientId = sanitizeCredentialValue(
              parsed.searchParams.get("client_id")
            );
            if (discoveredClientId) {
              store.setGDriveTokens({ clientId: discoveredClientId });
            }
          } catch {
            // Ignore malformed URL parsing
          }
          return url;
        }
      }
    } catch {
      // Backend unreachable
    }
  }

  throw new Error(
    "Google OAuth Client ID is not configured. Add a Client ID in Drive Settings or ensure your backend server is online."
  );
}

/**
 * Build same-origin Cloudflare Edge download proxy URL with optional fresh OAuth token.
 */
export function buildEdgeDownloadUrl(
  fileId: string,
  fileName: string,
  token?: string | null,
  options?: { backendUrl?: string | null; inline?: boolean }
): string {
  const params = new URLSearchParams({ id: fileId, name: fileName });
  const cleanToken = sanitizeAccessToken(token);
  if (cleanToken) {
    params.set("token", cleanToken);
  }
  const cleanBackend = sanitizeCredentialValue(options?.backendUrl);
  if (cleanBackend) {
    params.set("backend", cleanBackend);
  }
  if (options?.inline) {
    params.set("inline", "true");
  }
  return `/download.aspx?${params.toString()}`;
}

/**
 * Download a Drive file without backend dependency.
 * Syncs the encrypted Edge session cookie before starting so paused large files can
 * resume hours later even after Worker cold-start or when the VPS backend is offline.
 * Prefers Cloudflare Edge proxy streaming (avoids buffering large files in browser RAM),
 * falling back to resumable direct API fetch when running without the Edge Worker.
 */
export async function downloadDriveFile(
  file: Pick<DriveFileItem, "id" | "name" | "mimeType">,
  onProgress?: (p: { percent: number; loaded: number; speed?: string }) => void
): Promise<"edge" | "direct"> {
  let token = await getValidAccessToken();
  await syncSessionToEdgeWorker({ accessToken: token });
  let edgeUrl = buildEdgeDownloadUrl(file.id, file.name, token);

  const probeEdgeHead = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    try {
      return await fetch(url, {
        method: "HEAD",
        credentials: "same-origin",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  };

  try {
    let headRes = await probeEdgeHead(edgeUrl);
    if (headRes.status === 401 || headRes.status === 502 || headRes.status === 504) {
      if (headRes.status === 401) {
        markTokenRejected(token);
      }
      token = await getValidAccessToken(true, headRes.status === 401 ? token : undefined);
      await syncSessionToEdgeWorker({ accessToken: token });
      edgeUrl = buildEdgeDownloadUrl(file.id, file.name, token);
      headRes = await probeEdgeHead(edgeUrl);
    }
    if (headRes.ok && headRes.headers.get("X-Accelerated-By")) {
      const a = document.createElement("a");
      a.href = edgeUrl;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return "edge";
    }
  } catch (err) {
    if (err instanceof GDriveApiError && err.status === 401) {
      throw err;
    }
    // Edge proxy unavailable (e.g. local Vite dev) -> fallback to direct API download
  }

  await directDownloadFile(file.id, file.name, file.mimeType, onProgress);
  return "direct";
}

/**
 * Test Google Drive connection directly.
 * When `overrideToken` is provided, tests that exact token without mutating appStore first.
 */
export async function directTestConnection(
  overrideToken?: string
): Promise<{ success: boolean; user: string; email: string }> {
  if (overrideToken !== undefined) {
    const cleanToken = sanitizeAccessToken(overrideToken);
    if (!cleanToken) {
      throw new GDriveApiError(
        "Invalid access token format. Paste a valid Google OAuth 2 access token without spaces.",
        401
      );
    }
    const res = await fetch(`${GDRIVE_API_BASE}/about?fields=storageQuota,user`, {
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      if (res.status === 401) {
        throw new GDriveApiError(
          "Invalid or expired Google Drive access token. Please use a fresh OAuth 2 access token or sign in via Google OAuth.",
          401,
          errorBody
        );
      }
      const message =
        errorBody?.error?.message ||
        errorBody?.detail ||
        `Google Drive API error (${res.status}): ${res.statusText}`;
      throw new GDriveApiError(message, res.status, errorBody);
    }
    const data = await res.json();
    const u = data.user || {};
    return {
      success: true,
      user: u.displayName || "Google User",
      email: u.emailAddress || "Connected",
    };
  }

  const quota = await directGetStorageQuota();
  return {
    success: true,
    user: quota.user_name || "Google User",
    email: quota.user_email || "Connected",
  };
}
