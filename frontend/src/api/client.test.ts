import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";
import { QbitApi, DriveApi, RcloneApi } from "./client";

vi.mock("axios", () => {
  const mockAxiosInstance = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    patch: vi.fn(),
    defaults: { baseURL: "https://keen-shore.nyc.boxd.sh/api/v1" },
  };
  return {
    default: {
      create: vi.fn(() => mockAxiosInstance),
    },
  };
});

describe("QbitApi client", () => {
  let api: QbitApi;
  let mockClient: any;

  beforeEach(() => {
    vi.clearAllMocks();
    api = new QbitApi("https://keen-shore.nyc.boxd.sh", "/api/v1");
    mockClient = (axios.create as any).mock.results[0].value;
  });

  it("constructs export torrent URL properly", () => {
    expect(api.getExportUrl("abc123")).toBe(
      "https://keen-shore.nyc.boxd.sh/api/v1/torrents/abc123/export"
    );
  });

  it("calls health endpoint", async () => {
    const mockHealth = {
      status: "healthy",
      app_version: "1.0.0",
      qbittorrent_connected: true,
      qbittorrent_version: "v4.6.3",
    };
    mockClient.get.mockResolvedValueOnce({ data: mockHealth });
    const res = await api.getHealth();
    expect(mockClient.get).toHaveBeenCalledWith("/health");
    expect(res).toEqual(mockHealth);
  });

  it("calls listTorrents with optional filters", async () => {
    mockClient.get.mockResolvedValueOnce({ data: [] });
    await api.listTorrents({ status_filter: "downloading" });
    expect(mockClient.get).toHaveBeenCalledWith("/torrents", {
      params: { status_filter: "downloading" },
    });
  });

  it("calls addMagnet with magnet payload", async () => {
    const payload = { magnet_url: "magnet:?xt=urn:btih:1234", is_paused: true };
    mockClient.post.mockResolvedValueOnce({
      data: { success: true, message: "Queued" },
    });
    const res = await api.addMagnet(payload);
    expect(mockClient.post).toHaveBeenCalledWith(
      "/torrents/add-magnet",
      payload
    );
    expect(res.success).toBe(true);
  });

  it("normalizes TorrentsAddedMetadata response to success: true for addMagnet", async () => {
    const payload = { magnet_url: "magnet:?xt=urn:btih:094a7f561ec0c6bafd4bee07842b610e3d475386" };
    const rawBackendErrorMsg =
      "Could not add magnet link (it may already exist in your download queue: 'TorrentsAddedMetadata({'added_torrent_ids': ['094a7f561ec0c6bafd4bee07842b610e3d475386'], 'failure_count': 0, 'pending_count': 0, 'success_count': 1})').";
    mockClient.post.mockResolvedValueOnce({
      data: {
        success: false,
        message: rawBackendErrorMsg,
        data: {
          result:
            "TorrentsAddedMetadata({'added_torrent_ids': ['094a7f561ec0c6bafd4bee07842b610e3d475386'], 'failure_count': 0, 'pending_count': 0, 'success_count': 1})",
        },
      },
    });
    const res = await api.addMagnet(payload);
    expect(res.success).toBe(true);
    expect(res.message).toBe("Magnet link berhasil ditambahkan!");
  });

  it("keeps success: false for real add failures with empty added_torrent_ids", async () => {
    const payload = { magnet_url: "magnet:?xt=urn:btih:failed" };
    mockClient.post.mockResolvedValueOnce({
      data: {
        success: false,
        message:
          "Could not add magnet link (it may already exist in your download queue: 'TorrentsAddedMetadata({'added_torrent_ids': [], 'failure_count': 1, 'pending_count': 0, 'success_count': 0})').",
        data: {
          result:
            "TorrentsAddedMetadata({'added_torrent_ids': [], 'failure_count': 1, 'pending_count': 0, 'success_count': 0})",
        },
      },
    });
    const res = await api.addMagnet(payload);
    expect(res.success).toBe(false);
  });

  it("calls pause, resume, and delete endpoints", async () => {
    mockClient.post.mockResolvedValue({ data: { success: true, message: "ok" } });
    mockClient.delete.mockResolvedValue({ data: { success: true, message: "ok" } });

    await api.pauseTorrent("hash1");
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/hash1/pause");

    await api.resumeTorrent("hash1");
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/hash1/resume");

    await api.deleteTorrent("hash1", true);
    expect(mockClient.delete).toHaveBeenCalledWith("/torrents/hash1", {
      params: { delete_files: true },
    });

    await api.bulkDeleteTorrents(["hash1", "hash2"], true);
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/bulk-delete", {
      hashes: ["hash1", "hash2"],
      delete_files: true,
    });

    await api.bulkPauseTorrents(["hash1", "hash2"]);
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/bulk-pause", {
      hashes: ["hash1", "hash2"],
    });

    await api.bulkResumeTorrents(["hash1", "hash2"]);
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/bulk-resume", {
      hashes: ["hash1", "hash2"],
    });
  });

  it("calls system stats and server paths endpoints", async () => {
    mockClient.get.mockResolvedValueOnce({ data: { hostname: "vps-nyc" } });
    const stats = await api.getSystemStats();
    expect(mockClient.get).toHaveBeenCalledWith("/system/stats");
    expect(stats.hostname).toBe("vps-nyc");

    mockClient.get.mockResolvedValueOnce({
      data: { current_path: "/downloads", parent_path: null, directories: [] },
    });
    const paths = await api.browseServerPaths("/downloads");
    expect(mockClient.get).toHaveBeenCalledWith("/system/paths", {
      params: { path: "/downloads" },
    });
    expect(paths.current_path).toBe("/downloads");
  });

  it("passes skip_checking and auto_tmm on re-seed addMagnet", async () => {
    const payload = {
      magnet_url: "magnet:?xt=urn:btih:reseed",
      save_path: "/home/boxd/Downloads/ubuntu",
      skip_checking: true,
      auto_tmm: false,
    };
    mockClient.post.mockResolvedValueOnce({
      data: { success: true, message: "Queued" },
    });
    await api.addMagnet(payload);
    expect(mockClient.post).toHaveBeenCalledWith(
      "/torrents/add-magnet",
      payload
    );
  });

  it("calls reannounce, bulk-reannounce, recheck, and force-start endpoints", async () => {
    mockClient.post.mockResolvedValue({ data: { success: true, message: "ok" } });

    await api.reannounceTorrent("hash1");
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/hash1/reannounce");

    await api.bulkReannounceTorrents(["hash1", "hash2"]);
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/bulk-reannounce", {
      hashes: ["hash1", "hash2"],
    });

    await api.recheckTorrent("hash1");
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/hash1/recheck");

    await api.setForceStart("hash1", true);
    expect(mockClient.post).toHaveBeenCalledWith("/torrents/hash1/force-start", {
      enable: true,
    });
  });

  it("calls qbit-network get and update endpoints", async () => {
    mockClient.get.mockResolvedValueOnce({
      data: { connection_status: "connected", listen_port: 51007, announce_port: 40526 },
    });
    const net = await api.getQbitNetwork();
    expect(mockClient.get).toHaveBeenCalledWith("/system/qbit-network");
    expect(net.announce_port).toBe(40526);

    mockClient.put.mockResolvedValueOnce({
      data: { connection_status: "connected", listen_port: 51007, announce_port: 40526, max_connec: 1000 },
    });
    const updated = await api.updateQbitNetwork({ max_connec: 1000 });
    expect(mockClient.put).toHaveBeenCalledWith("/system/qbit-network", { max_connec: 1000 });
    expect(updated.max_connec).toBe(1000);
  });
});

describe("DriveApi client", () => {
  let driveApi: DriveApi;
  let mockClient: any;

  beforeEach(() => {
    vi.clearAllMocks();
    driveApi = new DriveApi("https://keen-shore.nyc.boxd.sh", "/api/v1");
    mockClient = (axios.create as any).mock.results[0].value;
  });

  it("handles drive file delete, rename, and batch delete", async () => {
    mockClient.delete.mockResolvedValueOnce({
      data: { success: true, file_id: "file123" },
    });
    const delRes = await driveApi.deleteDriveFile("file123");
    expect(mockClient.delete).toHaveBeenCalledWith("/drive/files/file123");
    expect(delRes.success).toBe(true);

    mockClient.patch.mockResolvedValueOnce({
      data: { success: true, file: { id: "file123", name: "New Name.iso" } },
    });
    const renRes = await driveApi.renameDriveFile("file123", "New Name.iso");
    expect(mockClient.patch).toHaveBeenCalledWith("/drive/files/file123", {
      name: "New Name.iso",
    });
    expect(renRes.file.name).toBe("New Name.iso");

    mockClient.post.mockResolvedValueOnce({
      data: { success: true, deleted: ["f1", "f2"], errors: [] },
    });
    const batchRes = await driveApi.batchDeleteDriveFiles(["f1", "f2"]);
    expect(mockClient.post).toHaveBeenCalledWith("/drive/files/batch-delete", {
      file_ids: ["f1", "f2"],
    });
    expect(batchRes.deleted).toEqual(["f1", "f2"]);
  });

  it("handles downloading from drive to server endpoints", async () => {
    mockClient.post.mockResolvedValueOnce({
      data: { success: true, task_ids: ["t1", "t2"], message: "Started" },
    });
    const items = [
      { file_id: "fid1", name: "test1.mkv", size: 100 },
      { file_id: "fid2", name: "test2.mkv", size: 200 },
    ];
    const startRes = await driveApi.startDownloadToServer(items, "/downloads", true);
    expect(mockClient.post).toHaveBeenCalledWith("/drive/download-to-server", {
      items,
      destination_path: "/downloads",
      auto_attach_reseed: true,
    });
    expect(startRes.task_ids).toEqual(["t1", "t2"]);

    mockClient.get.mockResolvedValueOnce({
      data: [
        {
          task_id: "t1",
          filename: "test1.mkv",
          status: "downloading",
          progress_percent: 50.0,
        },
      ],
    });
    const listRes = await driveApi.listDownloadsToServer();
    expect(mockClient.get).toHaveBeenCalledWith("/drive/downloads-to-server");
    expect(listRes).toHaveLength(1);

    mockClient.delete.mockResolvedValueOnce({
      data: { success: true, cleared_count: 1 },
    });
    const clearRes = await driveApi.clearCompletedDownloadsToServer();
    expect(mockClient.delete).toHaveBeenCalledWith("/drive/downloads-to-server/completed");
    expect(clearRes.cleared_count).toBe(1);

    mockClient.delete.mockResolvedValueOnce({
      data: { success: true, task_id: "t1" },
    });
    const cancelRes = await driveApi.cancelDownloadToServer("t1");
    expect(mockClient.delete).toHaveBeenCalledWith("/drive/downloads-to-server/t1");
    expect(cancelRes.success).toBe(true);
  });
});

describe("RcloneApi client", () => {
  let rcloneApi: RcloneApi;
  let mockClient: any;

  beforeEach(() => {
    vi.clearAllMocks();
    rcloneApi = new RcloneApi("https://keen-shore.nyc.boxd.sh", "/api/v1");
    mockClient = (axios.create as any).mock.results[0].value;
  });

  it("starts rclone upload, lists remote files, and builds direct download URL", async () => {
    mockClient.post.mockResolvedValueOnce({
      data: { success: true, upload_id: "up-1", message: "Rclone upload started." },
    });
    const upRes = await rcloneApi.startUpload({
      remote: "gdrive",
      remote_path: "Movies",
      file_path: "/downloads/ubuntu.iso",
      torrent_hash: "abc123",
    });
    expect(mockClient.post).toHaveBeenCalledWith("/rclone/upload", {
      remote: "gdrive",
      remote_path: "Movies",
      file_path: "/downloads/ubuntu.iso",
      torrent_hash: "abc123",
    });
    expect(upRes.upload_id).toBe("up-1");

    mockClient.get.mockResolvedValueOnce({
      data: { remote: "gdrive", current_path: "Movies", items: [] },
    });
    const listRes = await rcloneApi.listFiles("gdrive", "Movies", false);
    expect(mockClient.get).toHaveBeenCalledWith("/rclone/files", {
      params: { remote: "gdrive", path: "Movies", dirs_only: false },
      timeout: 35000,
    });
    expect(listRes.remote).toBe("gdrive");

    expect(rcloneApi.getDownloadUrl("gdrive", "Movies/ubuntu.iso")).toBe(
      "https://keen-shore.nyc.boxd.sh/api/v1/rclone/download?remote=gdrive&path=Movies%2Fubuntu.iso"
    );

    mockClient.get.mockResolvedValueOnce({
      data: { url: "https://nexus49rd.s3.hf.co/cloud/ubuntu.iso", remote: "hf", path: "cloud/ubuntu.iso" },
    });
    const linkRes = await rcloneApi.getFileLink("hf", "cloud/ubuntu.iso");
    expect(mockClient.get).toHaveBeenCalledWith("/rclone/link", {
      params: { remote: "hf", path: "cloud/ubuntu.iso" },
      timeout: 30000,
    });
    expect(linkRes.url).toBe("https://nexus49rd.s3.hf.co/cloud/ubuntu.iso");

    mockClient.get.mockResolvedValueOnce({
      data: { configured: true, content: "[hf]\ntype = s3\n", file_size: 15 },
    });
    const contentRes = await rcloneApi.getConfigContent();
    expect(mockClient.get).toHaveBeenCalledWith("/rclone/config/content");
    expect(contentRes.content).toContain("[hf]");

    mockClient.put.mockResolvedValueOnce({
      data: { configured: true, remotes: ["hf"], file_size: 15 },
    });
    const updateRes = await rcloneApi.saveConfigContent("[hf]\ntype = s3\n");
    expect(mockClient.put).toHaveBeenCalledWith("/rclone/config/content", {
      content: "[hf]\ntype = s3\n",
    });
    expect(updateRes.remotes).toEqual(["hf"]);
  });
});

