import { describe, it, expect, beforeEach, vi } from "vitest";

const memoryStorage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => memoryStorage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memoryStorage.set(key, value);
  },
  removeItem: (key: string) => {
    memoryStorage.delete(key);
  },
  clear: () => {
    memoryStorage.clear();
  },
});

import { useAppStore } from "./appStore";

describe("useAppStore", () => {
  beforeEach(() => {
    memoryStorage.clear();
    useAppStore.setState({
      instances: [
        {
          id: "default-vps",
          name: "Production VPS (NYC)",
          url: "https://keen-shore.nyc.boxd.sh",
          apiPrefix: "/api/v1",
          color: "#6366f1",
        },
      ],
      activeInstanceId: "default-vps",
      selectedTorrents: new Set(),
      deleteConfirmHashes: null,
    });
  });

  it("manages multi-instance additions, updates, and removal", () => {
    const store = useAppStore.getState();
    store.addInstance({
      id: "eu-box",
      name: "EU Seedbox",
      url: "https://eu.example.com",
      apiPrefix: "/api/v1",
    });

    expect(useAppStore.getState().instances).toHaveLength(2);

    store.toggleTorrentSelection("h1");
    expect(useAppStore.getState().selectedTorrents.size).toBe(1);

    store.setActiveInstance("eu-box");
    expect(useAppStore.getState().activeInstanceId).toBe("eu-box");
    expect(useAppStore.getState().selectedTorrents.size).toBe(0);

    store.updateInstance("eu-box", { name: "EU Box 2" });
    expect(
      useAppStore.getState().instances.find((i) => i.id === "eu-box")?.name
    ).toBe("EU Box 2");

    store.removeInstance("eu-box");
    expect(useAppStore.getState().instances).toHaveLength(1);
    expect(useAppStore.getState().activeInstanceId).toBe("default-vps");
  });

  it("toggles batch selections and sets bulk delete hashes", () => {
    const store = useAppStore.getState();
    store.toggleTorrentSelection("h1");
    store.toggleTorrentSelection("h2");
    expect(Array.from(useAppStore.getState().selectedTorrents)).toEqual([
      "h1",
      "h2",
    ]);

    store.toggleTorrentSelection("h1");
    expect(Array.from(useAppStore.getState().selectedTorrents)).toEqual(["h2"]);

    store.selectAllTorrents(["h1", "h2", "h3"]);
    expect(useAppStore.getState().selectedTorrents.size).toBe(3);

    store.setDeleteConfirmHashes(["h1", "h2"]);
    expect(useAppStore.getState().deleteConfirmHashes).toEqual(["h1", "h2"]);

    store.clearSelection();
    expect(useAppStore.getState().selectedTorrents.size).toBe(0);
  });

  it("opens add torrent modal with re-seed prefill and clears on close", () => {
    const store = useAppStore.getState();
    store.openAddTorrentWithPrefill({
      savePath: "/home/boxd/Downloads/complete",
      reseedMode: true,
      skipChecking: true,
      title: "ubuntu.iso",
    });

    expect(useAppStore.getState().addTorrentModalOpen).toBe(true);
    expect(useAppStore.getState().addTorrentPrefill?.savePath).toBe(
      "/home/boxd/Downloads/complete"
    );
    expect(useAppStore.getState().addTorrentPrefill?.reseedMode).toBe(true);

    store.setAddTorrentModalOpen(false);
    expect(useAppStore.getState().addTorrentModalOpen).toBe(false);
    expect(useAppStore.getState().addTorrentPrefill).toBeNull();
  });

  it("persists and retrieves torrent ratios across re-seeds by hash and title", () => {
    const store = useAppStore.getState();
    store.saveTorrentRatio("hash123", "Ubuntu 24.04 ISO", 1.85);

    // Can lookup by hash
    expect(useAppStore.getState().getTorrentRatio("hash123")).toBe(1.85);
    // Can lookup by name for re-seeds
    expect(useAppStore.getState().getTorrentRatio(undefined, "Ubuntu 24.04 ISO")).toBe(1.85);

    // When re-seed hash is new, title lookup preserves the ratio
    expect(useAppStore.getState().getTorrentRatio("newHash456", "Ubuntu 24.04 ISO")).toBe(1.85);

    // Updates to higher ratio without regressing
    store.saveTorrentRatio("newHash456", "Ubuntu 24.04 ISO", 2.1);
    expect(useAppStore.getState().getTorrentRatio("newHash456", "Ubuntu 24.04 ISO")).toBe(2.1);
  });

  it("tracks completed Google Drive uploads by hash and filename", () => {
    const store = useAppStore.getState();
    store.markDriveUploadCompleted({
      torrent_hash: "hash789",
      filename: "archlinux.iso",
      drive_file_id: "drive-file-123",
    });

    const completed = useAppStore.getState().completedDriveUploads;
    expect(completed["hash789"]).toBeDefined();
    expect(completed["hash789"]?.filename).toBe("archlinux.iso");
    expect(completed["hash789"]?.drive_file_id).toBe("drive-file-123");

    expect(completed["archlinux.iso"]).toBeDefined();
    expect(completed["archlinux.iso"]?.drive_file_id).toBe("drive-file-123");
  });

  it("manages driveDefaultLocalPath configuration", () => {
    const store = useAppStore.getState();
    expect(store.driveDefaultLocalPath).toBeNull();
    store.setDriveDefaultLocalPath("/downloads/anime");
    expect(useAppStore.getState().driveDefaultLocalPath).toBe("/downloads/anime");
    store.setDriveDefaultLocalPath(null);
    expect(useAppStore.getState().driveDefaultLocalPath).toBeNull();
  });

  it("stores and manages direct Google Drive tokens and credentials", () => {
    const store = useAppStore.getState();
    expect(store.gdriveAccessToken).toBeNull();

    store.setGDriveTokens({
      accessToken: "ya29.test-access-token",
      refreshToken: "1//test-refresh-token",
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      expiry: 1700000000000,
    });

    const state = useAppStore.getState();
    expect(state.gdriveAccessToken).toBe("ya29.test-access-token");
    expect(state.gdriveRefreshToken).toBe("1//test-refresh-token");
    expect(state.gdriveClientId).toBe("test-client-id");
    expect(state.gdriveClientSecret).toBe("test-client-secret");
    expect(state.gdriveTokenExpiry).toBe(1700000000000);

    store.clearGDriveTokens();
    const clearedState = useAppStore.getState();
    expect(clearedState.gdriveAccessToken).toBeNull();
    expect(clearedState.gdriveRefreshToken).toBeNull();
    expect(clearedState.gdriveTokenExpiry).toBeNull();
    // Keeps client credentials intact across disconnects
    expect(clearedState.gdriveClientId).toBe("test-client-id");

    // Sanitizes Bearer prefixes and rejects malformed tokens
    store.setGDriveTokens({ accessToken: "  Bearer ya29.sanitized-token  " });
    expect(useAppStore.getState().gdriveAccessToken).toBe("ya29.sanitized-token");
    store.setGDriveTokens({ accessToken: "Bearer " });
    expect(useAppStore.getState().gdriveAccessToken).toBeNull();
  });
});
