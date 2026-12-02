import axios, { type AxiosInstance } from "axios";
import { normalizeTorrentActionResponse } from "@/lib/utils";
import type {
  AddMagnetRequest,
  HealthStatus,
  LocalFilesResponse,
  RenameFileResponse,
  ServerPathsResponse,
  SystemStats,
  QbitNetworkStatus,
  QbitNetworkSettingsUpdate,
  TorrentActionResponse,
  TorrentItem,
  DriveBreadcrumb,
  DriveFileItem,
  DriveListResponse,
  DriveStorageQuota,
  DriveUploadProgress,
  DriveDownloadProgress,
  DriveDownloadToServerItem,
  ProwlarrAddPayload,
  ProwlarrConfigPayload,
  ProwlarrConfigResponse,
  ProwlarrSearchResult,
  ProwlarrTestResponse,
  RcloneConfigResponse,
  RcloneContentResponse,
  RcloneLinkResponse,
  RcloneListResponse,
  RcloneUploadProgress,
} from "@/types";

export function createApiClient(baseUrl: string, apiPrefix = "/api/v1"): AxiosInstance {
  return axios.create({
    baseURL: `${baseUrl}${apiPrefix}`,
    timeout: 10000,
    headers: { "Content-Type": "application/json" },
  });
}

export class QbitApi {
  private client: AxiosInstance;

  constructor(baseUrl: string, apiPrefix = "/api/v1") {
    this.client = createApiClient(baseUrl, apiPrefix);
  }

  async getHealth(): Promise<HealthStatus> {
    const { data } = await this.client.get<HealthStatus>("/health");
    return data;
  }

  async listTorrents(params?: {
    status_filter?: string;
    category?: string;
    tag?: string;
  }): Promise<TorrentItem[]> {
    const { data } = await this.client.get<TorrentItem[]>("/torrents", { params });
    return data;
  }

  async getTorrent(hash: string): Promise<TorrentItem> {
    const { data } = await this.client.get<TorrentItem>(`/torrents/${hash}`);
    return data;
  }

  async addMagnet(payload: AddMagnetRequest): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      "/torrents/add-magnet",
      payload
    );
    return normalizeTorrentActionResponse(
      data,
      "Magnet link berhasil ditambahkan!"
    );
  }

  async addTorrentFile(
    file: File,
    options?: {
      save_path?: string;
      category?: string;
      is_paused?: boolean;
      tags?: string;
      skip_checking?: boolean;
      auto_tmm?: boolean;
    }
  ): Promise<TorrentActionResponse> {
    const formData = new FormData();
    formData.append("file", file);
    if (options?.save_path) formData.append("save_path", options.save_path);
    if (options?.category) formData.append("category", options.category);
    if (options?.is_paused !== undefined)
      formData.append("is_paused", String(options.is_paused));
    if (options?.tags) formData.append("tags", options.tags);
    if (options?.skip_checking !== undefined)
      formData.append("skip_checking", String(options.skip_checking));
    if (options?.auto_tmm !== undefined)
      formData.append("auto_tmm", String(options.auto_tmm));

    const { data } = await this.client.post<TorrentActionResponse>(
      "/torrents/add-file",
      formData,
      { headers: { "Content-Type": "multipart/form-data" } }
    );
    return normalizeTorrentActionResponse(
      data,
      `File torrent '${file.name}' berhasil ditambahkan!`
    );
  }

  async getSystemStats(): Promise<SystemStats> {
    const { data } = await this.client.get<SystemStats>("/system/stats");
    return data;
  }

  async getQbitNetwork(): Promise<QbitNetworkStatus> {
    const { data } = await this.client.get<QbitNetworkStatus>("/system/qbit-network");
    return data;
  }

  async updateQbitNetwork(payload: QbitNetworkSettingsUpdate): Promise<QbitNetworkStatus> {
    const { data } = await this.client.put<QbitNetworkStatus>("/system/qbit-network", payload);
    return data;
  }

  async browseServerPaths(path?: string): Promise<ServerPathsResponse> {
    const { data } = await this.client.get<ServerPathsResponse>("/system/paths", {
      params: path ? { path } : undefined,
    });
    return data;
  }

  async listLocalFiles(path?: string, recursive = true): Promise<LocalFilesResponse> {
    const { data } = await this.client.get<LocalFilesResponse>("/system/files", {
      params: {
        path: path || undefined,
        recursive,
      },
    });
    return data;
  }

  async deleteLocalFile(path: string): Promise<{ success: boolean; message: string }> {
    const { data } = await this.client.delete<{ success: boolean; message: string }>(
      "/system/files",
      { params: { path } }
    );
    return data;
  }

  async renameLocalFile(path: string, newName: string): Promise<RenameFileResponse> {
    const { data } = await this.client.patch<RenameFileResponse>("/system/files", {
      path,
      new_name: newName,
    });
    return data;
  }

  async pauseTorrent(hash: string): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      `/torrents/${hash}/pause`
    );
    return data;
  }

  async resumeTorrent(hash: string): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      `/torrents/${hash}/resume`
    );
    return data;
  }

  async deleteTorrent(
    hash: string,
    deleteFiles = false
  ): Promise<TorrentActionResponse> {
    const { data } = await this.client.delete<TorrentActionResponse>(
      `/torrents/${hash}`,
      { params: { delete_files: deleteFiles } }
    );
    return data;
  }

  async bulkDeleteTorrents(
    hashes: string[],
    deleteFiles = false
  ): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      "/torrents/bulk-delete",
      { hashes, delete_files: deleteFiles }
    );
    return data;
  }

  async bulkPauseTorrents(hashes: string[]): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      "/torrents/bulk-pause",
      { hashes }
    );
    return data;
  }

  async bulkResumeTorrents(hashes: string[]): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      "/torrents/bulk-resume",
      { hashes }
    );
    return data;
  }

  async reannounceTorrent(hash: string): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      `/torrents/${hash}/reannounce`
    );
    return data;
  }

  async bulkReannounceTorrents(hashes: string[]): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      "/torrents/bulk-reannounce",
      { hashes }
    );
    return data;
  }

  async recheckTorrent(hash: string): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      `/torrents/${hash}/recheck`
    );
    return data;
  }

  async setForceStart(hash: string, enable: boolean): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>(
      `/torrents/${hash}/force-start`,
      { enable }
    );
    return data;
  }

  getExportUrl(hash: string): string {
    return `${this.client.defaults.baseURL}/torrents/${hash}/export`;
  }
}

export class DriveApi {
  private client: AxiosInstance;

  constructor(baseUrl: string, apiPrefix = "/api/v1") {
    this.client = createApiClient(baseUrl, apiPrefix);
  }

  async getAuthStatus(): Promise<{ authenticated: boolean; auth_url?: string | null }> {
    const { data } = await this.client.get<{ authenticated: boolean; auth_url?: string | null }>("/drive/auth/status");
    return data;
  }

  async getAuthUrl(redirectUri?: string): Promise<{ url: string; auth_url: string }> {
    const { data } = await this.client.get<{ auth_url?: string; url?: string }>("/drive/auth/url", {
      params: redirectUri ? { redirect_uri: redirectUri } : undefined,
    });
    const url = data.auth_url || data.url || "";
    return { url, auth_url: url };
  }

  async exchangeAuthCode(
    code: string,
    redirectUri?: string
  ): Promise<{ success: boolean; message: string }> {
    const { data } = await this.client.post<{ success: boolean; message: string }>(
      "/drive/auth/callback",
      { code, redirect_uri: redirectUri }
    );
    return data;
  }

  async logout(): Promise<{ success: boolean }> {
    const { data } = await this.client.post<{ success: boolean }>("/drive/auth/logout");
    return data;
  }

  async listFiles(folderId?: string, pageToken?: string): Promise<DriveListResponse> {
    const { data } = await this.client.get<DriveListResponse>("/drive/files", {
      params: { folder_id: folderId, page_token: pageToken },
    });
    return data;
  }

  async getFolderPath(fileId: string): Promise<DriveBreadcrumb[]> {
    const { data } = await this.client.get<DriveBreadcrumb[]>(
      `/drive/files/${fileId}/path`
    );
    return data;
  }

  async getFileMeta(fileId: string): Promise<DriveFileItem> {
    const { data } = await this.client.get<DriveFileItem>(`/drive/files/${fileId}/meta`);
    return data;
  }

  getCloudflareProxyDownloadUrl(fileId: string, filename?: string): string {
    const backendUrl = this.client.defaults.baseURL?.replace(/\/api\/v1\/?$/, "") || "";
    const params = new URLSearchParams({
      id: fileId,
      name: filename || "download",
      backend: backendUrl,
    });
    return `/download.aspx?${params.toString()}`;
  }

  getDirectStreamUrl(fileId: string): string {
    return `${this.client.defaults.baseURL}/drive/stream/${fileId}`;
  }

  async getStorageQuota(): Promise<DriveStorageQuota> {
    const { data } = await this.client.get<DriveStorageQuota>("/drive/storage");
    return data;
  }

  async emptyTrash(): Promise<{ success: boolean; message: string }> {
    const { data } = await this.client.delete<{ success: boolean; message: string }>(
      "/drive/trash"
    );
    return data;
  }

  async createFolder(
    name: string,
    parentId?: string
  ): Promise<DriveFileItem> {
    const { data } = await this.client.post<DriveFileItem>("/drive/folders", {
      name,
      parent_id: parentId,
    });
    return data;
  }

  async startUpload(
    filePath?: string,
    folderId?: string,
    torrentHash?: string
  ): Promise<{ upload_id: string }> {
    const payload: { file_path?: string; folder_id?: string; torrent_hash?: string } = {};
    if (filePath) payload.file_path = filePath;
    if (folderId) payload.folder_id = folderId;
    if (torrentHash) payload.torrent_hash = torrentHash;

    const { data } = await this.client.post<{ upload_id: string }>("/drive/upload", payload);
    return data;
  }

  async uploadFileDirect(
    file: File,
    folderId?: string
  ): Promise<{ upload_id: string }> {
    const formData = new FormData();
    formData.append("file", file);
    if (folderId) formData.append("folder_id", folderId);

    const { data } = await this.client.post<{ upload_id: string }>(
      "/drive/upload-file",
      formData,
      { headers: { "Content-Type": "multipart/form-data" } }
    );
    return data;
  }

  async getUploadProgress(uploadId: string): Promise<DriveUploadProgress> {
    const { data } = await this.client.get<DriveUploadProgress>(
      `/drive/upload/${uploadId}/progress`
    );
    return data;
  }

  async listUploads(): Promise<DriveUploadProgress[]> {
    const { data } = await this.client.get<DriveUploadProgress[]>("/drive/uploads");
    return data;
  }

  async clearCompletedUploads(): Promise<{ success: boolean; cleared_count: number }> {
    const { data } = await this.client.delete<{ success: boolean; cleared_count: number }>(
      "/drive/uploads/completed"
    );
    return data;
  }

  async startDownloadToServer(
    items: DriveDownloadToServerItem[],
    destinationPath?: string,
    autoAttachReseed?: boolean,
    accessToken?: string
  ): Promise<{ success: boolean; task_ids: string[]; message: string }> {
    const { data } = await this.client.post<{
      success: boolean;
      task_ids: string[];
      message: string;
    }>("/drive/download-to-server", {
      items,
      destination_path: destinationPath,
      auto_attach_reseed: !!autoAttachReseed,
      access_token: accessToken,
    });
    return data;
  }

  async listDownloadsToServer(): Promise<DriveDownloadProgress[]> {
    const { data } = await this.client.get<DriveDownloadProgress[]>(
      "/drive/downloads-to-server"
    );
    return data;
  }

  async getDownloadToServerProgress(taskId: string): Promise<DriveDownloadProgress> {
    const { data } = await this.client.get<DriveDownloadProgress>(
      `/drive/downloads-to-server/${taskId}/progress`
    );
    return data;
  }

  async clearCompletedDownloadsToServer(): Promise<{ success: boolean; cleared_count: number }> {
    const { data } = await this.client.delete<{ success: boolean; cleared_count: number }>(
      "/drive/downloads-to-server/completed"
    );
    return data;
  }

  async cancelDownloadToServer(taskId: string): Promise<{ success: boolean; task_id: string }> {
    const { data } = await this.client.delete<{ success: boolean; task_id: string }>(
      `/drive/downloads-to-server/${taskId}`
    );
    return data;
  }

  async getDownloadUrl(fileId: string): Promise<{ url: string; download_url: string }> {
    const { data } = await this.client.get<{ download_url?: string; url?: string }>(
      `/drive/download/${fileId}`
    );
    const url = data.download_url || data.url || "";
    return { url, download_url: url };
  }

  async deleteDriveFile(fileId: string): Promise<{ success: boolean; file_id: string }> {
    const { data } = await this.client.delete<{ success: boolean; file_id: string }>(
      `/drive/files/${fileId}`
    );
    return data;
  }

  async renameDriveFile(
    fileId: string,
    newName: string
  ): Promise<{ success: boolean; file: DriveFileItem }> {
    const { data } = await this.client.patch<{ success: boolean; file: DriveFileItem }>(
      `/drive/files/${fileId}`,
      { name: newName }
    );
    return data;
  }

  async batchDeleteDriveFiles(
    fileIds: string[]
  ): Promise<{ success: boolean; deleted: string[]; errors: any[] }> {
    const { data } = await this.client.post<{
      success: boolean;
      deleted: string[];
      errors: any[];
    }>("/drive/files/batch-delete", { file_ids: fileIds });
    return data;
  }

  async getDefaultPath(): Promise<{ folder_id: string | null; folder_name: string | null }> {
    const { data } = await this.client.get<{
      folder_id: string | null;
      folder_name: string | null;
    }>("/drive/default-path");
    return data;
  }

  async setDefaultPath(
    folderId: string,
    folderName: string
  ): Promise<{ success: boolean }> {
    const { data } = await this.client.post<{ success: boolean }>(
      "/drive/default-path",
      { folder_id: folderId, folder_name: folderName }
    );
    return data;
  }
}

export class ProwlarrApi {
  private client: AxiosInstance;

  constructor(baseUrl: string, apiPrefix = "/api/v1") {
    this.client = createApiClient(baseUrl, apiPrefix);
  }

  async getConfig(): Promise<ProwlarrConfigResponse> {
    const { data } = await this.client.get<ProwlarrConfigResponse>("/prowlarr/config");
    return data;
  }

  async saveConfig(payload: ProwlarrConfigPayload): Promise<ProwlarrConfigResponse> {
    const { data } = await this.client.put<ProwlarrConfigResponse>("/prowlarr/config", payload);
    return data;
  }

  async deleteConfig(): Promise<ProwlarrConfigResponse> {
    const { data } = await this.client.delete<ProwlarrConfigResponse>("/prowlarr/config");
    return data;
  }

  async testConnection(payload?: {
    url?: string;
    api_key?: string;
  }): Promise<ProwlarrTestResponse> {
    const { data } = await this.client.post<ProwlarrTestResponse>(
      "/prowlarr/test",
      payload ?? {}
    );
    return data;
  }

  async search(params: {
    query: string;
    type?: string;
    limit?: number;
    offset?: number;
  }): Promise<ProwlarrSearchResult[]> {
    const { data } = await this.client.get<ProwlarrSearchResult[]>("/prowlarr/search", {
      params,
      timeout: 35000,
    });
    return data;
  }

  async addToQbit(payload: ProwlarrAddPayload): Promise<TorrentActionResponse> {
    const { data } = await this.client.post<TorrentActionResponse>("/prowlarr/add", payload);
    return normalizeTorrentActionResponse(data, "Torrent added to qBittorrent!");
  }
}

export class RcloneApi {
  private client: AxiosInstance;

  constructor(baseUrl: string, apiPrefix = "/api/v1") {
    this.client = createApiClient(baseUrl, apiPrefix);
  }

  async getConfig(): Promise<RcloneConfigResponse> {
    const { data } = await this.client.get<RcloneConfigResponse>("/rclone/config");
    return data;
  }

  async saveConfigFromUrl(url: string): Promise<RcloneConfigResponse> {
    const { data } = await this.client.post<RcloneConfigResponse>("/rclone/config/url", { url });
    return data;
  }

  async uploadConfigFile(file: File): Promise<RcloneConfigResponse> {
    const formData = new FormData();
    formData.append("file", file);
    const { data } = await this.client.post<RcloneConfigResponse>("/rclone/config/upload", formData, {
      headers: { "Content-Type": "multipart/form-data" },
    });
    return data;
  }

  async deleteConfig(): Promise<RcloneConfigResponse> {
    const { data } = await this.client.delete<RcloneConfigResponse>("/rclone/config");
    return data;
  }

  async getConfigContent(): Promise<RcloneContentResponse> {
    const { data } = await this.client.get<RcloneContentResponse>("/rclone/config/content");
    return data;
  }

  async saveConfigContent(content: string): Promise<RcloneConfigResponse> {
    const { data } = await this.client.put<RcloneConfigResponse>("/rclone/config/content", {
      content,
    });
    return data;
  }

  async startUpload(payload: {
    remote: string;
    remote_path?: string;
    file_path?: string;
    torrent_hash?: string;
  }): Promise<{ success: boolean; upload_id: string; message: string }> {
    const { data } = await this.client.post<{
      success: boolean;
      upload_id: string;
      message: string;
    }>("/rclone/upload", {
      remote: payload.remote,
      remote_path: payload.remote_path ?? "",
      file_path: payload.file_path,
      torrent_hash: payload.torrent_hash,
    });
    return data;
  }

  async listUploads(): Promise<RcloneUploadProgress[]> {
    const { data } = await this.client.get<RcloneUploadProgress[]>("/rclone/uploads");
    return data;
  }

  async getUploadProgress(uploadId: string): Promise<RcloneUploadProgress> {
    const { data } = await this.client.get<RcloneUploadProgress>(
      `/rclone/upload/${uploadId}/progress`
    );
    return data;
  }

  async clearCompletedUploads(): Promise<{ success: boolean; cleared_count: number }> {
    const { data } = await this.client.delete<{ success: boolean; cleared_count: number }>(
      "/rclone/uploads/completed"
    );
    return data;
  }

  async listFiles(
    remote: string,
    path = "",
    dirsOnly = false
  ): Promise<RcloneListResponse> {
    const { data } = await this.client.get<RcloneListResponse>("/rclone/files", {
      params: { remote, path, dirs_only: dirsOnly },
      timeout: 35000,
    });
    return data;
  }

  async createFolder(
    remote: string,
    path: string
  ): Promise<{ success: boolean; remote: string; path: string }> {
    const { data } = await this.client.post<{
      success: boolean;
      remote: string;
      path: string;
    }>("/rclone/mkdir", { remote, path }, { timeout: 25000 });
    return data;
  }

  async getFileLink(remote: string, path: string): Promise<RcloneLinkResponse> {
    const { data } = await this.client.get<RcloneLinkResponse>("/rclone/link", {
      params: { remote, path },
      timeout: 30000,
    });
    return data;
  }

  getDownloadUrl(remote: string, path: string): string {
    const base = this.client.defaults.baseURL || "";
    const params = new URLSearchParams({ remote, path });
    return `${base}/rclone/download?${params.toString()}`;
  }
}

