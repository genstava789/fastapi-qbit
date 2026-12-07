/**
 * Cloudflare Worker: Edge Download Proxy & Static Assets SPA Router
 * Reference & architecture inspired by: GoogleDriveIndex (GDI)
 * https://gitlab.com/GoogleDriveIndex/Google-Drive-Index
 *
 * Supported Routes:
 *  - GET /file/:fileId/:fileName   -> Direct edge stream & download from Google Drive API v3
 *  - GET /file/:fileId/:fileName?view=1 -> Serve interactive Preview UI (SPA)
 *  - GET /preview/:fileId/:fileName     -> Serve interactive Preview UI (SPA)
 *  - GET /download.aspx?id=:id&name=:name -> Direct edge download (GDI style)
 *  - GET /proxy/stream/:fileId           -> Inline stream for HTML5 players
 *  - Default                             -> Serve SPA static assets
 */

interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  DEFAULT_BACKEND_URL?: string;
  GDRIVE_CLIENT_ID?: string;
  GDRIVE_CLIENT_SECRET?: string;
  GDRIVE_REFRESH_TOKEN?: string;
}

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

// In-memory token cache in the Cloudflare Worker isolate
let cachedToken: TokenCache | null = null;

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
};

function inferStreamMimeType(fileName: string, reportedMime?: string | null): string {
  if (reportedMime && reportedMime !== "application/octet-stream") {
    return reportedMime;
  }
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  return EXTENSION_MIME_MAP[ext] || reportedMime || "application/octet-stream";
}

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

function sanitizeBearerToken(raw?: string | null): string | null {
  if (!raw) return null;
  let value = raw.trim();
  while (/^bearer\s+/i.test(value)) {
    value = value.replace(/^bearer\s+/i, "").trim();
  }
  if (!value || /^bearer$/i.test(value) || /\s/.test(value)) return null;
  return value;
}

function parseUtcExpiryMs(raw?: string | number | null): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    s = `${s}Z`;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function refreshViaGoogleOAuth(
  clientId: string,
  clientSecret: string | undefined,
  refreshToken: string
): Promise<{ accessToken: string; expiresAt: number } | null> {
  const params = new URLSearchParams({
    client_id: clientId,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  if (clientSecret) {
    params.append("client_secret", clientSecret);
  }
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  if (!resp.ok) return null;
  const data: any = await resp.json();
  const token = sanitizeBearerToken(data?.access_token);
  if (!token) return null;
  const expiresIn = Number(data.expires_in || 3600);
  return {
    accessToken: token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 300) * 1000,
  };
}

/**
 * Obtain a valid Google Drive OAuth access token.
 */
async function getAccessToken(
  backendBase: string,
  env: Env,
  forceRefresh = false,
  explicitToken?: string | null
): Promise<string> {
  const cleanExplicit = sanitizeBearerToken(explicitToken);
  if (cleanExplicit && !forceRefresh) {
    return cleanExplicit;
  }

  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedToken.expiresAt > now + 60000) {
    return cachedToken.accessToken;
  }

  // 1. Direct refresh if Worker environment contains OAuth secrets
  const clientId = env.GDRIVE_CLIENT_ID;
  const clientSecret = env.GDRIVE_CLIENT_SECRET;
  if (env.GDRIVE_REFRESH_TOKEN && clientId && clientSecret) {
    try {
      const refreshed = await refreshViaGoogleOAuth(
        clientId,
        clientSecret,
        env.GDRIVE_REFRESH_TOKEN
      );
      if (refreshed) {
        cachedToken = refreshed;
        return refreshed.accessToken;
      }
    } catch (e) {
      console.warn("Direct OAuth refresh failed, falling back to backend:", e);
    }
  }

  // 2. Retrieve active token from FastAPI backend
  const query = forceRefresh ? "?force_refresh=true" : "";
  const tokenUrl = `${backendBase.replace(/\/+$/, "")}/api/v1/drive/token${query}`;
  const resp = await fetch(tokenUrl, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(4000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(
      `Failed to fetch Google Drive token from backend (${resp.status}): ${errText || resp.statusText}`
    );
  }

  const tokenData: any = await resp.json();
  const backendToken = sanitizeBearerToken(tokenData.access_token);
  const parsedExpiry = parseUtcExpiryMs(tokenData.expiry);
  const isStaleOrSame =
    !backendToken ||
    (forceRefresh && cleanExplicit !== null && backendToken === cleanExplicit) ||
    (parsedExpiry !== null && parsedExpiry <= now + 30000);

  if (isStaleOrSame && tokenData.refresh_token && tokenData.client_id) {
    try {
      const refreshed = await refreshViaGoogleOAuth(
        tokenData.client_id,
        tokenData.client_secret,
        tokenData.refresh_token
      );
      if (refreshed) {
        cachedToken = refreshed;
        return refreshed.accessToken;
      }
    } catch (e) {
      console.warn("Worker fallback OAuth refresh failed:", e);
    }
  }

  if (!backendToken || isStaleOrSame) {
    throw new Error("Backend did not return a valid, non-expired Google Drive access_token");
  }

  cachedToken = {
    accessToken: backendToken,
    expiresAt: parsedExpiry ? Math.min(parsedExpiry - 60000, now + 3000 * 1000) : now + 3000 * 1000,
  };

  return backendToken;
}

/**
 * Fetch file metadata from Google Drive API v3
 */
async function fetchFileMetadata(
  fileId: string,
  token: string
): Promise<{ meta: any | null; status: number }> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?fields=id,name,mimeType,size,fileExtension&supportsAllDrives=true`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return { meta: null, status: res.status };
  return { meta: await res.json(), status: res.status };
}

/**
 * Stream file directly from Google Drive API v3 alt=media
 */
async function streamGoogleDriveFile(
  fileId: string,
  explicitFileName: string | null,
  isInline: boolean,
  exportFmt: string | null,
  backendBase: string,
  env: Env,
  request: Request
): Promise<Response> {
  const clientRange = request.headers.get("Range");
  const reqUrl = new URL(request.url);
  const explicitToken =
    reqUrl.searchParams.get("token") ||
    request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ||
    null;

  try {
    let token = await getAccessToken(backendBase, env, false, explicitToken);
    let metaResult = await fetchFileMetadata(fileId, token);

    // If metadata fetch failed with 401, refresh token and retry
    if (metaResult.status === 401) {
      token = await getAccessToken(backendBase, env, true, explicitToken);
      metaResult = await fetchFileMetadata(fileId, token);
    }

    const meta = metaResult.meta;
    if (metaResult.status === 401) {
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
          },
        }
      );
    }

    const fileName = explicitFileName || meta?.name || `file_${fileId}`;
    const mimeType = inferStreamMimeType(fileName, meta?.mimeType);

    // Fast-path for HEAD requests (probing size/name by download managers or curl -I)
    if (request.method === "HEAD") {
      const cleanAscii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "");
      const utf8Encoded = encodeURIComponent(fileName);
      const disposition = isInline
        ? `inline; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`
        : `attachment; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`;
      const headHeaders = new Headers();
      headHeaders.set("Content-Disposition", disposition);
      headHeaders.set("Content-Type", mimeType);
      headHeaders.set("Accept-Ranges", "bytes");
      headHeaders.set("Access-Control-Allow-Origin", "*");
      headHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      headHeaders.set(
        "Access-Control-Expose-Headers",
        "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type"
      );
      if (meta?.size) headHeaders.set("Content-Length", String(meta.size));
      headHeaders.set("X-Accelerated-By", "Cloudflare Workers Edge (GDI Proxy)");
      headHeaders.set("Cache-Control", "public, max-age=3600");
      return new Response(null, { status: 200, headers: headHeaders });
    }

    // Handle Google Workspace documents (Docs, Sheets, Slides) via Export API
    const exportEntry = GDOC_EXPORT_FORMATS[mimeType];
    if (exportEntry) {
      const targetFmt = exportFmt || exportEntry.ext;
      const exportMime = exportEntry.mime;
      const exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        fileId
      )}/export?mimeType=${encodeURIComponent(exportMime)}`;

      const exportResp = await fetch(exportUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!exportResp.ok) {
        const errText = await exportResp.text();
        return new Response(
          JSON.stringify({
            error: `Failed to export Google Workspace file: ${errText}`,
            status: exportResp.status,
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
      const cleanAscii = exportFileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "");
      const utf8Encoded = encodeURIComponent(exportFileName);

      const exportHeaders = new Headers(exportResp.headers);
      exportHeaders.set(
        "Content-Disposition",
        isInline
          ? `inline; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`
          : `attachment; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`
      );
      exportHeaders.set("Content-Type", exportMime);
      exportHeaders.set("Access-Control-Allow-Origin", "*");
      exportHeaders.set("Cache-Control", "public, max-age=3600");

      return new Response(exportResp.body, {
        status: 200,
        headers: exportHeaders,
      });
    }

    // Direct Google Drive API v3 alt=media binary streaming (GDI architecture)
    const gdriveMediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      fileId
    )}?alt=media&supportsAllDrives=true`;

    const driveHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (clientRange) {
      driveHeaders["Range"] = clientRange;
    }

    let gdriveResp = await fetch(gdriveMediaUrl, {
      method: "GET",
      headers: driveHeaders,
    });

    // If 401 Unauthorized, refresh token and retry once
    if (gdriveResp.status === 401) {
      token = await getAccessToken(backendBase, env, true);
      driveHeaders["Authorization"] = `Bearer ${token}`;
      gdriveResp = await fetch(gdriveMediaUrl, {
        method: "GET",
        headers: driveHeaders,
      });
    }

    // If Google Drive returned an error status (e.g. 404, 403)
    if (!gdriveResp.ok && gdriveResp.status !== 206) {
      const errBody = await gdriveResp.text();

      // Graceful fallback to backend stream endpoint if direct edge fetch failed
      const fallbackUrl = `${backendBase.replace(/\/+$/, "")}/api/v1/drive/stream/${encodeURIComponent(fileId)}`;
      const fallbackHeaders: Record<string, string> = {};
      if (clientRange) fallbackHeaders["Range"] = clientRange;

      try {
        const backendResp = await fetch(fallbackUrl, {
          headers: fallbackHeaders,
          signal: AbortSignal.timeout(3000),
        });

        if (backendResp.ok || backendResp.status === 206) {
          const fbHeaders = new Headers(backendResp.headers);
          fbHeaders.set("Access-Control-Allow-Origin", "*");
          fbHeaders.set("X-Stream-Source", "Backend-Fallback");
          return new Response(backendResp.body, {
            status: backendResp.status,
            headers: fbHeaders,
          });
        }
      } catch {
        // Backend offline/unreachable; fall through to return Google Drive API error
      }

      // Return structured JSON error instead of corrupt HTML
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
          },
        }
      );
    }

    // Build accelerated edge streaming response with clean RFC 6266 headers
    const cleanAscii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "");
    const utf8Encoded = encodeURIComponent(fileName);
    const disposition = isInline
      ? `inline; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`
      : `attachment; filename="${cleanAscii}"; filename*=UTF-8''${utf8Encoded}`;

    const respHeaders = new Headers();
    respHeaders.set("Content-Disposition", disposition);
    respHeaders.set("Content-Type", mimeType);
    respHeaders.set("Accept-Ranges", "bytes");
    respHeaders.set("Access-Control-Allow-Origin", "*");
    respHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    respHeaders.set(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type"
    );
    respHeaders.set("X-Accelerated-By", "Cloudflare Workers Edge (GDI Proxy)");
    respHeaders.set("Cache-Control", "public, max-age=3600");

    if (gdriveResp.headers.has("Content-Length")) {
      respHeaders.set("Content-Length", gdriveResp.headers.get("Content-Length")!);
    } else if (meta?.size) {
      respHeaders.set("Content-Length", String(meta.size));
    }

    if (gdriveResp.headers.has("Content-Range")) {
      respHeaders.set("Content-Range", gdriveResp.headers.get("Content-Range")!);
    }

    return new Response(gdriveResp.body, {
      status: gdriveResp.status,
      statusText: gdriveResp.statusText,
      headers: respHeaders,
    });
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        error: "Edge Download Proxy Error",
        message: err?.message || String(err),
        fileId,
      }),
      {
        status: 502,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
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
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Range, Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    const backendBase =
      url.searchParams.get("backend") ||
      env.DEFAULT_BACKEND_URL ||
      "https://keen-shore.nyc.boxd.sh";

    // ── Check Request Destination & Purpose ─────────────────────────────────
    // Browser page navigation (address bar, link click, page refresh F5) sends:
    // Sec-Fetch-Dest: document and Accept: text/html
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
      // If the browser is viewing/refreshing the preview page (not an explicit download action):
      // Serve the SPA Preview UI so page refresh (F5) reloads the page without auto-downloading!
      if ((isDocNavigation || explicitPreview) && !explicitDownload) {
        return env.ASSETS.fetch(request);
      }

      // Otherwise (explicit download click, ?download=1, media element stream, IDM/curl):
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
        env,
        request
      );
    }

    // ── Default: Serve Single Page Application (SPA) Static Assets ──────────
    return env.ASSETS.fetch(request);
  },
};
