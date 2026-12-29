import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { useAppStore } from "@/stores/appStore";
import {
  directListFiles,
  directGetFolderPath,
  directGetFileMeta,
  directCreateFolder,
  directRenameFile,
  directDeleteFile,
  directGetStorageQuota,
  directEmptyTrash,
  getValidAccessToken,
  directTestConnection,
  buildEdgeDownloadUrl,
  downloadDriveFile,
  directDownloadFile,
  syncSessionToEdgeWorker,
  clearRejectedGDriveTokens,
  resolveDriveAuthUrl,
  GDriveApiError,
} from "./gdriveDirect";
import {
  sanitizeAccessToken,
  parseTokenExpiry,
  isGDriveAuthError,
} from "@/lib/gdriveToken";

describe("gdriveDirect", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearRejectedGDriveTokens();
    useAppStore.setState({
      gdriveAccessToken: "test-valid-token",
      gdriveTokenExpiry: Date.now() + 3600 * 1000,
      gdriveRefreshToken: "test-refresh-token",
      gdriveClientId: "test-client-id",
      gdriveClientSecret: "test-client-secret",
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("retrieves valid access token from appStore directly", async () => {
    const token = await getValidAccessToken();
    expect(token).toBe("test-valid-token");
  });

  it("fetches file list directly from Google Drive API v3 without backend", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        files: [
          {
            id: "f1",
            name: "Movies",
            mimeType: "application/vnd.google-apps.folder",
            parents: ["root"],
          },
          {
            id: "f2",
            name: "sample.mkv",
            mimeType: "video/x-matroska",
            size: "104857600",
            modifiedTime: "2026-01-01T00:00:00Z",
            parents: ["root"],
            webContentLink: "https://drive.google.com/uc?id=f2&export=download",
          },
        ],
        nextPageToken: null,
      }),
    });

    const res = await directListFiles("root");
    expect(res.files).toHaveLength(2);
    expect(res.files[0].id).toBe("f1");
    expect(res.files[0].name).toBe("Movies");
    expect(res.files[1].name).toBe("sample.mkv");
    expect(res.files[1].size).toBe(104857600);
    expect(res.currentFolderId).toBe("root");
    expect(res.currentFolderName).toBe("My Drive");

    // Verify called Google Drive API v3 directly
    const calledUrl = (globalThis.fetch as any).mock.calls[0][0];
    expect(calledUrl).toContain("https://www.googleapis.com/drive/v3/files");
    expect(decodeURIComponent(calledUrl).replace(/\+/g, " ")).toContain("'root' in parents");

    const calledHeaders = (globalThis.fetch as any).mock.calls[0][1].headers;
    expect(calledHeaders.get("Authorization")).toBe("Bearer test-valid-token");
  });

  it("builds folder breadcrumbs directly from Google Drive API", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("sub-folder-id")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            id: "sub-folder-id",
            name: "Anime",
            parents: ["parent-folder-id"],
          }),
        });
      }
      if (url.includes("parent-folder-id")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            id: "parent-folder-id",
            name: "Media",
            parents: ["root"],
          }),
        });
      }
      return Promise.reject(new Error("Not found"));
    });

    const crumbs = await directGetFolderPath("sub-folder-id");
    expect(crumbs).toHaveLength(3);
    expect(crumbs[0]).toEqual({ id: "root", name: "My Drive" });
    expect(crumbs[1]).toEqual({ id: "parent-folder-id", name: "Media" });
    expect(crumbs[2]).toEqual({ id: "sub-folder-id", name: "Anime" });
  });

  it("fetches single file metadata directly", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: "doc-123",
        name: "Notes.pdf",
        mimeType: "application/pdf",
        size: "2048",
        modifiedTime: "2026-03-01T12:00:00Z",
        parents: ["root"],
        webContentLink: "https://drive.google.com/uc?id=doc-123&export=download",
      }),
    });

    const meta = await directGetFileMeta("doc-123");
    expect(meta.id).toBe("doc-123");
    expect(meta.name).toBe("Notes.pdf");
    expect(meta.mimeType).toBe("application/pdf");
    expect(meta.size).toBe(2048);
  });

  it("creates a folder directly in Google Drive", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: "new-folder-99",
        name: "New Project",
        mimeType: "application/vnd.google-apps.folder",
        parents: ["root"],
      }),
    });

    const created = await directCreateFolder("New Project", "root");
    expect(created.id).toBe("new-folder-99");
    expect(created.name).toBe("New Project");

    const call = (globalThis.fetch as any).mock.calls[0];
    expect(call[1].method).toBe("POST");
    expect(JSON.parse(call[1].body)).toEqual({
      name: "New Project",
      mimeType: "application/vnd.google-apps.folder",
      parents: ["root"],
    });
  });

  it("renames a file directly in Google Drive", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: "file-55",
        name: "Renamed.txt",
        mimeType: "text/plain",
      }),
    });

    const renamed = await directRenameFile("file-55", "Renamed.txt");
    expect(renamed.id).toBe("file-55");
    expect(renamed.name).toBe("Renamed.txt");

    const call = (globalThis.fetch as any).mock.calls[0];
    expect(call[1].method).toBe("PATCH");
    expect(JSON.parse(call[1].body)).toEqual({ name: "Renamed.txt" });
  });

  it("deletes a file directly in Google Drive by moving to trash", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: "file-del",
        trashed: true,
      }),
    });

    const res = await directDeleteFile("file-del");
    expect(res.success).toBe(true);
    expect(res.file_id).toBe("file-del");

    const call = (globalThis.fetch as any).mock.calls[0];
    expect(call[1].method).toBe("PATCH");
    expect(JSON.parse(call[1].body)).toEqual({ trashed: true });
  });

  it("retrieves storage quota and user info directly from about endpoint", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        storageQuota: {
          limit: "107374182400",
          usage: "53687091200",
          usageInDrive: "50000000000",
          usageInTrash: "3687091200",
        },
        user: {
          displayName: "Alex Boxd",
          emailAddress: "alex@example.com",
          photoLink: "https://example.com/avatar.jpg",
        },
      }),
    });

    const quota = await directGetStorageQuota();
    expect(quota.limit).toBe(107374182400);
    expect(quota.usage).toBe(53687091200);
    expect(quota.user_name).toBe("Alex Boxd");
    expect(quota.user_email).toBe("alex@example.com");
    expect(quota.user_photo).toBe("https://example.com/avatar.jpg");
  });

  it("empties trash directly via Google Drive API", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
    });

    const res = await directEmptyTrash();
    expect(res.success).toBe(true);
    expect(res.message).toBe("Google Drive trash emptied");

    const call = (globalThis.fetch as any).mock.calls[0];
    expect(call[1].method).toBe("DELETE");
    expect(call[0]).toContain("/files/trash");
  });

  it("tests connection directly and returns user details", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        storageQuota: { limit: "1000", usage: "500" },
        user: {
          displayName: "Tester User",
          emailAddress: "test@gmail.com",
        },
      }),
    });

    const res = await directTestConnection();
    expect(res.success).toBe(true);
    expect(res.user).toBe("Tester User");
    expect(res.email).toBe("test@gmail.com");
  });

  it("refreshes OAuth token directly without backend and builds Edge download URL", async () => {
    useAppStore.setState({
      gdriveAccessToken: "expired-token",
      gdriveTokenExpiry: Date.now() - 10000,
      gdriveRefreshToken: "valid-refresh-token",
      gdriveClientId: "test-client-id",
      gdriveClientSecret: "test-client-secret",
    });

    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "fresh-direct-token",
            expires_in: 3600,
          }),
        });
      }
      if (String(url).includes("/drive/sync-token")) {
        return Promise.reject(new Error("Connection refused: backend stopped"));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const token = await getValidAccessToken();
    expect(token).toBe("fresh-direct-token");

    const edgeUrl = buildEdgeDownloadUrl("file-99", "movie 1080p.mkv", token);
    expect(edgeUrl).toBe("/download.aspx?id=file-99&name=movie+1080p.mkv&token=fresh-direct-token");
  });

  it("downloads via Edge proxy without touching backend when X-Accelerated-By header is present", async () => {
    const mockClick = vi.fn();
    const fakeAnchor = { href: "", download: "", click: mockClick };
    const origDocument = globalThis.document;
    (globalThis as any).document = {
      createElement: vi.fn(() => fakeAnchor),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    };

    try {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          "X-Accelerated-By": "Cloudflare Workers Edge (GDI Proxy)",
        }),
      });

      const mode = await downloadDriveFile({
        id: "file-777",
        name: "episode.mkv",
        mimeType: "video/x-matroska",
      });

      expect(mode).toBe("edge");
      expect(mockClick).toHaveBeenCalledTimes(1);
      expect(fakeAnchor.href).toContain("/download.aspx?id=file-777&name=episode.mkv&token=test-valid-token");
    } finally {
      (globalThis as any).document = origDocument;
    }
  });

  it("falls back to direct Google Drive API download if Edge proxy is unavailable", async () => {
    const mockClick = vi.fn();
    const origDocument = globalThis.document;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;

    const fakeAnchor = { href: "", download: "", click: mockClick };
    (globalThis as any).document = {
      createElement: vi.fn(() => fakeAnchor),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    };
    URL.createObjectURL = vi.fn(() => "blob:mock-url");
    URL.revokeObjectURL = vi.fn();

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).startsWith("/download.aspx") && init?.method === "HEAD") {
        // Local Vite dev returns index.html without X-Accelerated-By
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "text/html" }),
        });
      }
      if (String(url).includes("https://www.googleapis.com/drive/v3/files/file-888?alt=media")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          blob: async () => new Blob(["hello"]),
        });
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    try {
      const mode = await downloadDriveFile({
        id: "file-888",
        name: "notes.txt",
        mimeType: "text/plain",
      });
      expect(mode).toBe("direct");
      expect(mockClick).toHaveBeenCalledTimes(1);
      expect(fakeAnchor.download).toBe("notes.txt");
    } finally {
      (globalThis as any).document = origDocument;
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it("sanitizes Bearer prefixes, quotes, and rejects malformed tokens", () => {
    expect(sanitizeAccessToken("  Bearer ya29.abc123  ")).toBe("ya29.abc123");
    expect(sanitizeAccessToken('"Bearer ya29.quoted"')).toBe("ya29.quoted");
    expect(sanitizeAccessToken("ya29.with space")).toBeNull();
    expect(sanitizeAccessToken("Bearer ")).toBeNull();
    expect(sanitizeAccessToken("Bearer")).toBeNull();
    expect(sanitizeAccessToken("")).toBeNull();

    // Parses Python naive UTC ISO datetime strictly as UTC
    expect(parseTokenExpiry("2026-12-07T03:00:00")).toBe(Date.parse("2026-12-07T03:00:00Z"));
    expect(parseTokenExpiry("2026-12-07T03:00:00Z")).toBe(Date.parse("2026-12-07T03:00:00Z"));

    expect(
      isGDriveAuthError(
        new Error(
          "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential."
        )
      )
    ).toBe(true);
  });

  it("self-heals on Google 401 even when backend returns the same dead token alongside refresh credentials", async () => {
    // Frontend has an expired/revoked token and lacks client_secret
    useAppStore.setState({
      gdriveAccessToken: "dead-token-1",
      gdriveTokenExpiry: Date.now() + 3600 * 1000,
      gdriveRefreshToken: null,
      gdriveClientId: null,
      gdriveClientSecret: null,
    });

    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).startsWith("https://www.googleapis.com/drive/v3/files")) {
        const callCount = (globalThis.fetch as any).mock.calls.filter((c: any[]) =>
          String(c[0]).startsWith("https://www.googleapis.com/drive/v3/files")
        ).length;
        if (callCount === 1) {
          return Promise.resolve({
            ok: false,
            status: 401,
            statusText: "Unauthorized",
            json: async () => ({
              error: {
                code: 401,
                message:
                  "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.",
              },
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ files: [{ id: "f1", name: "Recovered.mkv", mimeType: "video/x-matroska" }] }),
        });
      }

      if (String(url).includes("/drive/token")) {
        // Simulates an un-updated backend returning the exact same dead token without expiry,
        // but including refresh_token + client_id + client_secret
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "dead-token-1",
            expiry: null,
            refresh_token: "1//backend-refresh",
            client_id: "backend-cid",
            client_secret: "backend-csec",
          }),
        });
      }

      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "fresh-healed-token",
            expires_in: 3600,
          }),
        });
      }

      if (String(url).includes("/drive/sync-token")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
      }

      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const res = await directListFiles("root");
    expect(res.files).toHaveLength(1);
    expect(res.files[0].name).toBe("Recovered.mkv");
    expect(useAppStore.getState().gdriveAccessToken).toBe("fresh-healed-token");
  });

  it("clears dead credentials and prevents infinite retry loop when refresh fails with invalid_grant and backend repeats dead token", async () => {
    useAppStore.setState({
      gdriveAccessToken: "zombie-token",
      gdriveTokenExpiry: Date.now() + 3600 * 1000,
      gdriveRefreshToken: "revoked-refresh",
      gdriveClientId: "test-cid",
      gdriveClientSecret: "test-csec",
    });

    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).startsWith("https://www.googleapis.com/drive/v3/files")) {
        return Promise.resolve({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
          json: async () => ({
            error: {
              code: 401,
              message:
                "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.",
            },
          }),
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve({
          ok: false,
          status: 400,
          json: async () => ({ error: "invalid_grant", error_description: "Token has been expired or revoked." }),
        });
      }
      if (String(url).includes("/drive/token")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ access_token: "zombie-token", expiry: null }),
        });
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    await expect(directListFiles("root")).rejects.toThrow(GDriveApiError);

    // Dead access token & revoked refresh token must be cleared so UI prompts clean reconnect
    expect(useAppStore.getState().gdriveAccessToken).toBeNull();
    expect(useAppStore.getState().gdriveRefreshToken).toBeNull();

    // Subsequent auth status check must NOT re-accept the same rejected zombie token from backend
    await expect(getValidAccessToken()).rejects.toThrow(GDriveApiError);
    expect(useAppStore.getState().gdriveAccessToken).toBeNull();
  });

  it("does not return an already-expired token when refresh and backend both fail", async () => {
    useAppStore.setState({
      gdriveAccessToken: "expired-manual-token",
      gdriveTokenExpiry: Date.now() - 60_000,
      gdriveRefreshToken: null,
      gdriveClientId: null,
      gdriveClientSecret: null,
    });

    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Backend offline"));

    await expect(getValidAccessToken()).rejects.toThrow(GDriveApiError);
    expect(useAppStore.getState().gdriveAccessToken).toBeNull();
  });

  it("validates override token in directTestConnection without mutating store on failure", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: async () => ({
        error: {
          code: 401,
          message: "Request had invalid authentication credentials.",
        },
      }),
    });

    await expect(directTestConnection("Bearer bad-token-xyz")).rejects.toThrow(
      /Invalid or expired Google Drive access token/i
    );
    // Original valid token in store remains untouched
    expect(useAppStore.getState().gdriveAccessToken).toBe("test-valid-token");
  });

  it("falls back to backend /drive/auth/url when frontend OAuth client_id is empty", async () => {
    useAppStore.setState({
      gdriveClientId: null,
      gdriveClientSecret: null,
    });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        auth_url:
          "https://accounts.google.com/o/oauth2/auth?client_id=server-client-id.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fexample.com%2Fdrive",
      }),
    });

    const url = await resolveDriveAuthUrl("https://example.com/drive", "");
    expect(url).toContain("server-client-id.apps.googleusercontent.com");
    expect(useAppStore.getState().gdriveClientId).toBe(
      "server-client-id.apps.googleusercontent.com"
    );
  });

  it("syncs OAuth refresh session to /api/edge/session and retries Edge HEAD probe on 504", async () => {
    const mockClick = vi.fn();
    const fakeAnchor = { href: "", download: "", click: mockClick };
    const origDocument = globalThis.document;
    (globalThis as any).document = {
      createElement: vi.fn(() => fakeAnchor),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    };

    let headAttempts = 0;
    let sessionSyncCalls = 0;

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/edge/session" && init?.method === "POST") {
        sessionSyncCalls++;
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "application/json" }),
          json: async () => ({ ok: true, hasRefreshCreds: true }),
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ access_token: "ya29.recovered-after-504", expires_in: 3600 }),
        });
      }
      if (String(url).includes("/drive/sync-token")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
      }
      if (String(url).startsWith("/download.aspx") && init?.method === "HEAD") {
        headAttempts++;
        if (headAttempts === 1) {
          return Promise.resolve({
            ok: false,
            status: 504,
            headers: new Headers(),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({
            "X-Accelerated-By": "Cloudflare Workers Edge (GDI Proxy)",
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    try {
      const synced = await syncSessionToEdgeWorker();
      expect(synced).toBe(true);

      const mode = await downloadDriveFile({
        id: "big-iso-504",
        name: "filebig.iso",
        mimeType: "application/x-iso9660-image",
      });
      expect(mode).toBe("edge");
      expect(headAttempts).toBe(2);
      expect(sessionSyncCalls).toBeGreaterThanOrEqual(2);
      expect(fakeAnchor.href).toContain("token=ya29.recovered-after-504");
    } finally {
      (globalThis as any).document = origDocument;
    }
  });

  it("resumes directDownloadFile using Range header when stream disconnects mid-transfer", async () => {
    const mockClick = vi.fn();
    const fakeAnchor = { href: "", download: "", click: mockClick };
    const origDocument = globalThis.document;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;

    let capturedBlob: Blob | null = null;
    (globalThis as any).document = {
      createElement: vi.fn(() => fakeAnchor),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    };
    URL.createObjectURL = vi.fn((b: Blob) => {
      capturedBlob = b;
      return "blob:resumed";
    });
    URL.revokeObjectURL = vi.fn();

    const part1 = new Uint8Array([1, 2, 3, 4]);
    const part2 = new Uint8Array([5, 6, 7, 8]);
    let calls = 0;

    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      calls++;
      const headers = new Headers(init?.headers || {});
      if (calls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(part1);
            controller.close(); // Premature EOF after 4 of 8 bytes
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "Content-Length": "8" },
          })
        );
      }
      expect(headers.get("Range")).toBe("bytes=4-");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(part2);
          controller.close();
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 206,
          headers: { "Content-Range": "bytes 4-7/8", "Content-Length": "4" },
        })
      );
    });

    try {
      await directDownloadFile("file-resumable", "chunked.bin", "application/octet-stream");
      expect(calls).toBe(2);
      expect(mockClick).toHaveBeenCalledTimes(1);
      expect(capturedBlob).not.toBeNull();
      const buf = new Uint8Array(await capturedBlob!.arrayBuffer());
      expect(Array.from(buf)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      (globalThis as any).document = origDocument;
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
