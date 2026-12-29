import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker, {
  __resetWorkerStateForTests,
  buildStrongETag,
  isIfRangeSatisfied,
  parseSingleByteRange,
  type Env,
} from "./worker";

function createMockEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: {
      fetch: vi.fn(async () => new Response("<html>SPA</html>", { status: 200 })),
    },
    DEFAULT_BACKEND_URL: "https://backend.example.com",
    ...overrides,
  };
}

function makeBytes(length: number, offset = 0): Uint8Array<ArrayBuffer> {
  const arr = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i++) {
    arr[i] = (i + offset) % 251;
  }
  return arr;
}

describe("Cloudflare Worker Edge Download Proxy", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    __resetWorkerStateForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("parses byte ranges, builds strong ETags, and validates If-Range accurately", () => {
    expect(parseSingleByteRange("bytes=0-99", 1000)).toEqual({
      kind: "valid",
      start: 0,
      end: 99,
    });
    expect(parseSingleByteRange("bytes=500-", 1000)).toEqual({
      kind: "valid",
      start: 500,
      end: 999,
    });
    expect(parseSingleByteRange("bytes=-200", 1000)).toEqual({
      kind: "valid",
      start: 800,
      end: 999,
    });
    expect(parseSingleByteRange("bytes=1000-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseSingleByteRange("bytes=500-200", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseSingleByteRange("bytes=0-10, 20-30", 1000)).toEqual({ kind: "passthrough" });

    const etag = buildStrongETag("f1", {
      id: "f1",
      md5Checksum: "d41d8cd98f00b204e9800998ecf8427e",
    });
    expect(etag).toBe('"d41d8cd98f00b204e9800998ecf8427e"');

    const lastMod = "Mon, 01 Dec 2026 10:00:00 GMT";
    expect(isIfRangeSatisfied(etag, etag, lastMod)).toBe(true);
    expect(isIfRangeSatisfied('"different-etag"', etag, lastMod)).toBe(false);
    expect(isIfRangeSatisfied(`W/${etag}`, etag, lastMod)).toBe(false);
    expect(isIfRangeSatisfied(lastMod, etag, lastMod)).toBe(true);
    expect(isIfRangeSatisfied("Mon, 01 Dec 2026 09:00:00 GMT", etag, lastMod)).toBe(false);
  });

  it("resumes a paused large file after 4h cold-start using encrypted HttpOnly Edge session cookie without calling backend", async () => {
    const env = createMockEnv({ EDGE_SESSION_SECRET: "test-edge-secret-key" });

    // 1. Frontend syncs OAuth session before starting download
    const syncReq = new Request("https://qbit-ui.storage03.workers.dev/api/edge/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://qbit-ui.storage03.workers.dev",
      },
      body: JSON.stringify({
        accessToken: "ya29.initial-token",
        refreshToken: "1//persisted-refresh-token",
        clientId: "cid-123.apps.googleusercontent.com",
        clientSecret: "csec-123",
        expiry: Date.now() + 3600_000,
      }),
    });

    const syncResp = await worker.fetch(syncReq, env);
    expect(syncResp.status).toBe(200);
    const setCookie = syncResp.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain("__qbit_edge_gdrive=v1.");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    const cookiePair = setCookie.split(";")[0];

    // 2. Simulate 4-hour pause -> Cloudflare Worker isolate cold-starts (memory wiped!)
    __resetWorkerStateForTests();

    const payloadBytes = makeBytes(500, 1024);
    const backendCalls: string[] = [];

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers || {});
      const auth = headers.get("Authorization") || "";

      if (url.includes("backend.example.com")) {
        backendCalls.push(url);
        return Promise.reject(new Error("Backend VPS offline"));
      }

      if (url === "https://oauth2.googleapis.com/token") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ access_token: "ya29.fresh-after-4h", expires_in: 3600 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }

      // Expired URL token triggers 401
      if (auth === "Bearer ya29.expired-4h-ago") {
        return Promise.resolve(new Response("Unauthorized", { status: 401 }));
      }

      if (url.includes("fields=id,name,mimeType") && auth === "Bearer ya29.fresh-after-4h") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "1D7x2qsGfn9WDchX3Mjb0XlyC2usZBpt5",
              name: "filebig.iso",
              mimeType: "application/x-iso9660-image",
              size: "1524",
              md5Checksum: "abc123md5",
              modifiedTime: "2026-12-01T10:00:00Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }

      if (url.includes("alt=media") && auth === "Bearer ya29.fresh-after-4h") {
        expect(headers.get("Range")).toBe("bytes=1024-1523");
        return Promise.resolve(
          new Response(payloadBytes, {
            status: 206,
            headers: {
              "Content-Range": "bytes 1024-1523/1524",
              "Content-Length": "500",
            },
          })
        );
      }

      return Promise.reject(new Error(`Unexpected fetch: ${url} (${auth})`));
    });

    // 3. Browser resumes download with the original 4-hour-old expired URL token + Range + HttpOnly cookie
    const resumeReq = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=1D7x2qsGfn9WDchX3Mjb0XlyC2usZBpt5&name=filebig.iso&token=ya29.expired-4h-ago",
      {
        method: "GET",
        headers: {
          Range: "bytes=1024-",
          "If-Range": '"abc123md5"',
          Cookie: cookiePair,
        },
      }
    );

    const resumeResp = await worker.fetch(resumeReq, env);
    expect(resumeResp.status).toBe(206);
    expect(resumeResp.headers.get("Content-Range")).toBe("bytes 1024-1523/1524");
    expect(resumeResp.headers.get("Content-Length")).toBe("500");
    expect(resumeResp.headers.get("Accept-Ranges")).toBe("bytes");
    expect(resumeResp.headers.get("ETag")).toBe('"abc123md5"');
    expect(resumeResp.headers.get("Last-Modified")).toBe("Tue, 01 Dec 2026 10:00:00 GMT");
    expect(resumeResp.headers.get("Cache-Control")).toBe("private, no-transform");
    expect(backendCalls).toHaveLength(0);

    const received = new Uint8Array(await resumeResp.arrayBuffer());
    expect(received).toEqual(payloadBytes);
  });

  it("deduplicates concurrent token refreshes on multi-connection resume (IDM/Chrome) and caches rejected URL token", async () => {
    const env = createMockEnv({
      GDRIVE_CLIENT_ID: "env-cid",
      GDRIVE_REFRESH_TOKEN: "1//env-refresh",
    });

    let oauthRefreshCount = 0;

    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers || {});
      const auth = headers.get("Authorization") || "";

      if (url === "https://oauth2.googleapis.com/token") {
        oauthRefreshCount++;
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify({ access_token: "ya29.dedup-fresh", expires_in: 3600 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (auth === "Bearer ya29.dead-url-token") {
        return new Response("Unauthorized", { status: 401 });
      }

      if (url.includes("fields=id,name,mimeType")) {
        return new Response(
          JSON.stringify({
            id: "big-iso",
            name: "big.iso",
            mimeType: "application/octet-stream",
            size: "1000",
            md5Checksum: "etag-big",
          }),
          { status: 200 }
        );
      }

      if (url.includes("alt=media")) {
        const range = headers.get("Range") || "bytes=0-99";
        const m = /bytes=(\d+)-(\d+)/.exec(range)!;
        const start = Number(m[1]);
        const end = Number(m[2]);
        const len = end - start + 1;
        return new Response(makeBytes(len, start), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/1000`,
            "Content-Length": String(len),
          },
        });
      }

      throw new Error(`Unexpected URL: ${url}`);
    });

    // Fire 5 parallel range requests simultaneously with the same dead URL token
    const requests = [0, 200, 400, 600, 800].map(
      (start) =>
        new Request(
          "https://qbit-ui.storage03.workers.dev/download.aspx?id=big-iso&name=big.iso&token=ya29.dead-url-token",
          { headers: { Range: `bytes=${start}-${start + 199}` } }
        )
    );

    const responses = await Promise.all(requests.map((r) => worker.fetch(r, env)));
    for (const res of responses) {
      expect(res.status).toBe(206);
      await res.arrayBuffer();
    }

    // Only ONE OAuth refresh call despite 5 simultaneous 401s
    expect(oauthRefreshCount).toBe(1);

    // Next request with the same dead URL token skips 401 & reuses cached token directly
    const nextResp = await worker.fetch(
      new Request(
        "https://qbit-ui.storage03.workers.dev/download.aspx?id=big-iso&name=big.iso&token=ya29.dead-url-token",
        { headers: { Range: "bytes=0-99" } }
      ),
      env
    );
    expect(nextResp.status).toBe(206);
    expect(oauthRefreshCount).toBe(1);
  });

  it("transparently reconnects mid-stream from exact byte offset when Google Drive drops a large stream prematurely", async () => {
    const env = createMockEnv({
      GDRIVE_CLIENT_ID: "env-cid",
      GDRIVE_REFRESH_TOKEN: "1//env-refresh",
    });

    const fullData = makeBytes(1000, 0);
    let mediaCall = 0;

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers || {});

      if (url.includes("fields=id,name,mimeType")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "huge-file",
              name: "huge.iso",
              mimeType: "application/x-iso9660-image",
              size: "1000",
              md5Checksum: "md5-huge",
            }),
            { status: 200 }
          )
        );
      }

      if (url.includes("alt=media")) {
        mediaCall++;
        if (mediaCall === 1) {
          // Stream first 400 bytes across two pulls, then simulate mid-stream TCP reset!
          let step = 0;
          const truncatedStream = new ReadableStream<Uint8Array>({
            pull(controller) {
              step++;
              if (step === 1) {
                controller.enqueue(fullData.subarray(0, 250));
              } else if (step === 2) {
                controller.enqueue(fullData.subarray(250, 400));
              } else {
                controller.error(new Error("Upstream TCP connection reset by peer"));
              }
            },
          });
          return Promise.resolve(
            new Response(truncatedStream, {
              status: 200,
              headers: { "Content-Length": "1000" },
            })
          );
        }

        if (mediaCall === 2) {
          // Reconnect must request exact remaining range bytes=400-999
          expect(headers.get("Range")).toBe("bytes=400-999");
          return Promise.resolve(
            new Response(fullData.subarray(400, 1000), {
              status: 206,
              headers: {
                "Content-Range": "bytes 400-999/1000",
                "Content-Length": "600",
              },
            })
          );
        }
      }

      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const req = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=huge-file&name=huge.iso&token=ya29.valid"
    );
    const resp = await worker.fetch(req, env);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Content-Length")).toBe("1000");

    const received = new Uint8Array(await resp.arrayBuffer());
    expect(mediaCall).toBe(2);
    expect(received.byteLength).toBe(1000);
    expect(received).toEqual(fullData);
  });

  it("handles If-Range mismatch by serving full 200 OK, and returns 416 for out-of-bounds ranges", async () => {
    const env = createMockEnv();
    const fullData = makeBytes(256, 7);

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers || {});
      if (url.includes("fields=id,name,mimeType")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "range-test",
              name: "data.bin",
              mimeType: "application/octet-stream",
              size: "256",
              md5Checksum: "new-etag-v2",
              modifiedTime: "2026-12-10T00:00:00Z",
            }),
            { status: 200 }
          )
        );
      }
      if (url.includes("alt=media")) {
        // Because If-Range mismatched, Worker must NOT send Range header upstream
        expect(headers.get("Range")).toBeNull();
        return Promise.resolve(
          new Response(fullData, {
            status: 200,
            headers: { "Content-Length": "256" },
          })
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    // 1. Mismatched If-Range -> 200 OK full file
    const mismatchReq = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=range-test&token=ya29.valid",
      {
        headers: {
          Range: "bytes=100-",
          "If-Range": '"old-etag-v1"',
        },
      }
    );
    const mismatchResp = await worker.fetch(mismatchReq, env);
    expect(mismatchResp.status).toBe(200);
    expect(mismatchResp.headers.get("ETag")).toBe('"new-etag-v2"');
    expect(new Uint8Array(await mismatchResp.arrayBuffer())).toEqual(fullData);

    // 2. Out-of-bounds Range -> 416 Range Not Satisfiable with Content-Range: bytes */256
    const oobReq = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=range-test&token=ya29.valid",
      {
        headers: { Range: "bytes=999-" },
      }
    );
    const oobResp = await worker.fetch(oobReq, env);
    expect(oobResp.status).toBe(416);
    expect(oobResp.headers.get("Content-Range")).toBe("bytes */256");

    // 3. HEAD request with valid Range returns 206 with exact Content-Range & Content-Length
    const headRangeReq = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=range-test&token=ya29.valid",
      {
        method: "HEAD",
        headers: { Range: "bytes=100-199" },
      }
    );
    const headRangeResp = await worker.fetch(headRangeReq, env);
    expect(headRangeResp.status).toBe(206);
    expect(headRangeResp.headers.get("Content-Range")).toBe("bytes 100-199/256");
    expect(headRangeResp.headers.get("Content-Length")).toBe("100");
    expect(headRangeResp.headers.get("ETag")).toBe('"new-etag-v2"');
  });

  it("returns 504 with Retry-After (not 4s 502 abort) when backend token refresh genuinely times out", async () => {
    const env = createMockEnv({
      TOKEN_FETCH_TIMEOUT_MS: "1000", // Minimum override for fast test execution
    });

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("fields=id,name,mimeType")) {
        return Promise.resolve(new Response("Unauthorized", { status: 401 }));
      }
      if (url.includes("/api/v1/drive/token")) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason || new DOMException("Timed out", "TimeoutError"));
          });
        });
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const req = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=slow-id&name=filebig.iso&token=ya29.expired"
    );
    const resp = await worker.fetch(req, env);
    expect(resp.status).toBe(504);
    expect(resp.headers.get("Retry-After")).toBe("5");
    const body: any = await resp.json();
    expect(body.error).toBe("Edge Download Proxy Error");
    expect(body.stage).toBe("backend-token-fetch");
    expect(body.fileId).toBe("slow-id");
  });

  it("clears Edge session cookie and memory on DELETE /api/edge/session", async () => {
    const env = createMockEnv();
    const delReq = new Request("https://qbit-ui.storage03.workers.dev/api/edge/session", {
      method: "DELETE",
      headers: { Origin: "https://qbit-ui.storage03.workers.dev" },
    });
    const delResp = await worker.fetch(delReq, env);
    expect(delResp.status).toBe(200);
    expect(delResp.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("never aborts a slow large-file body stream after response headers arrive (connect-only timeout)", async () => {
    const env = createMockEnv({
      UPSTREAM_CONNECT_TIMEOUT_MS: "1000", // Minimum 1000ms connect timeout
    });
    const fullData = makeBytes(600, 3);

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("fields=id,name,mimeType")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "slow-stream-file",
              name: "large.iso",
              mimeType: "application/x-iso9660-image",
              size: "600",
              md5Checksum: "md5-slow-stream",
            }),
            { status: 200 }
          )
        );
      }
      if (url.includes("alt=media")) {
        let step = 0;
        const slowBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            // Confirm connect-timeout signal is NOT aborted even after >1000ms body transfer
            if (init?.signal?.aborted) {
              controller.error(new Error("Connect timeout erroneously aborted streaming body!"));
              return;
            }
            step++;
            if (step === 1) {
              controller.enqueue(fullData.subarray(0, 300));
            } else if (step === 2) {
              await new Promise((r) => setTimeout(r, 1200));
              if (init?.signal?.aborted) {
                controller.error(new Error("Connect timeout erroneously aborted streaming body!"));
                return;
              }
              controller.enqueue(fullData.subarray(300, 600));
            } else {
              controller.close();
            }
          },
        });
        return Promise.resolve(
          new Response(slowBody, {
            status: 200,
            headers: { "Content-Length": "600" },
          })
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const req = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=slow-stream-file&name=large.iso&token=ya29.valid"
    );
    const resp = await worker.fetch(req, env);
    expect(resp.status).toBe(200);
    const received = new Uint8Array(await resp.arrayBuffer());
    expect(received).toEqual(fullData);
  });

  it("refuses to corrupt a stream if upstream returns 200 instead of 206 during mid-stream reconnect", async () => {
    const env = createMockEnv();
    const fullData = makeBytes(500, 1);
    let mediaCall = 0;

    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("fields=id,name,mimeType")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "corrupt-guard",
              name: "guard.iso",
              mimeType: "application/octet-stream",
              size: "500",
            }),
            { status: 200 }
          )
        );
      }
      if (url.includes("alt=media")) {
        mediaCall++;
        if (mediaCall === 1) {
          let sent = false;
          const partial = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(fullData.subarray(0, 200));
              } else {
                controller.close(); // Premature EOF
              }
            },
          });
          return Promise.resolve(
            new Response(partial, { status: 200, headers: { "Content-Length": "500" } })
          );
        }
        // Misbehaving upstream returns 200 full file instead of 206 -> Worker must reject!
        return Promise.resolve(
          new Response(fullData, { status: 200, headers: { "Content-Length": "500" } })
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const req = new Request(
      "https://qbit-ui.storage03.workers.dev/download.aspx?id=corrupt-guard&token=ya29.valid"
    );
    const resp = await worker.fetch(req, env);
    expect(resp.status).toBe(200);
    // Reading stream to completion must reject rather than returning corrupted concatenated bytes
    await expect(resp.arrayBuffer()).rejects.toThrow(/interrupted/i);
  }, 15000);
});
