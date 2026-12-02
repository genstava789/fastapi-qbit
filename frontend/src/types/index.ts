export interface Instance {
  id: string;
  name: string;
  url: string;
  apiPrefix: string;
  icon?: string;
  color?: string;
}

export interface TorrentTracker {
  url: string;
  host?: string | null;
  status: number;
  status_label: string;
  msg: string;
  num_peers: number;
  num_seeds: number;
  num_leeches: number;
  tier: number;
}

export interface TorrentItem {
  hash: string;
  name: string;
  state: string;
  progress: number;
  total_size: number;
  downloaded: number;
  uploaded: number;
  download_speed: number;
  upload_speed: number;
  eta: number;
  save_path: string;
  content_path?: string;
  ratio?: number;
  num_seeds?: number;
  num_complete?: number;
  num_leechs?: number;
  num_incomplete?: number;
  added_on?: number;
  is_private?: boolean;
  tracker_host?: string | null;
  force_start?: boolean;
  reannounce_in?: number | null;
  error_message?: string | null;
  comment?: string | null;
  created_by?: string | null;
  trackers?: TorrentTracker[] | null;
}

export interface HealthStatus {
  status: string;
  app_version: string;
  qbittorrent_connected: boolean;
  qbittorrent_version: string | null;
  storage_writable?: boolean;
  storage_error?: string | null;
}

export interface TorrentActionResponse {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}

export interface AddMagnetRequest {
  magnet_url: string;
  save_path?: string;
  category?: string;
  is_paused?: boolean;
  tags?: string[];
  skip_checking?: boolean;
  auto_tmm?: boolean;
}

export interface SystemStats {
  hostname: string;
  os_name: string;
  architecture: string;
  active_user: string;
  cpu_percent: number;
  cpu_cores: number;
  ram_used_bytes: number;
  ram_total_bytes: number;
  ram_percent: number;
  disk_path: string;
  disk_free_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  disk_percent: number;
  uptime_seconds: number;
  public_ip: string | null;
  default_save_path?: string;
  disk_writable?: boolean;
  disk_error?: string | null;
}

export interface ServerPathItem {
  name: string;
  path: string;
}

export interface ServerFileItem {
  name: string;
  path: string;
  size: number;
  modified: number;
}

export interface ServerPathsResponse {
  current_path: string;
  parent_path: string | null;
  directories: ServerPathItem[];
  files?: ServerFileItem[];
}

export interface LocalFileItem {
  name: string;
  path: string;
  size: number;
  modified: number;
  is_directory: boolean;
  parent_path: string;
  torrent_hash?: string | null;
}

export interface LocalFilesResponse {
  root_path: string;
  files: LocalFileItem[];
}

export interface RenameFileResponse {
  success: boolean;
  message: string;
  old_path: string;
  new_path: string;
}

export interface ProwlarrSearchResult {
  title: string;
  size: number;
  seeders: number;
  leechers: number;
  magnetUrl?: string;
  downloadUrl?: string;
  infoUrl?: string;
  indexer: string;
  publishDate: string;
  categories: string[];
  guid?: string;
}

export interface ProwlarrConfigResponse {
  configured: boolean;
  url: string | null;
  has_api_key: boolean;
  api_key_masked: string | null;
  message?: string | null;
}

export interface ProwlarrConfigPayload {
  url: string;
  api_key?: string;
}

export interface ProwlarrTestResponse {
  connected: boolean;
  version?: string | null;
  app_name?: string | null;
  message: string;
}

export interface ProwlarrAddPayload {
  magnet_url?: string;
  download_url?: string;
  save_path?: string;
  category?: string;
  is_paused?: boolean;
}

export interface NetworkDiagnostics {
  publicIp: string;
  downloadSpeed?: number;
  uploadSpeed?: number;
  latency?: number;
  isp?: string;
}

export interface QbitNetworkStatus {
  connection_status: string;
  dht_nodes: number;
  last_external_address_v4?: string | null;
  listen_port: number;
  announce_port: number;
  announce_ip: string;
  random_port: boolean;
  upnp: boolean;
  max_connec: number;
  max_connec_per_torrent: number;
  max_uploads: number;
  max_uploads_per_torrent: number;
  connection_speed: number;
}

export interface QbitNetworkSettingsUpdate {
  listen_port?: number;
  announce_port?: number;
  announce_ip?: string;
  random_port?: boolean;
  upnp?: boolean;
  max_connec?: number;
  max_connec_per_torrent?: number;
  max_uploads?: number;
  max_uploads_per_torrent?: number;
  connection_speed?: number;
}

export interface FileItem {
  name: string;
  path: string;
  size: number;
  isDirectory: boolean;
  modifiedAt?: string;
  children?: FileItem[];
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size: number | null;
  modifiedTime: string | null;
  parents: string[] | null;
  parentId?: string | null;
  breadcrumbs?: DriveBreadcrumb[] | null;
  webViewLink?: string | null;
  webContentLink?: string | null;
  iconLink?: string | null;
  thumbnailLink?: string | null;
}

export interface DriveListResponse {
  files: DriveFileItem[];
  nextPageToken: string | null;
  currentFolderId?: string;
  currentFolderName?: string;
  parentId?: string | null;
  breadcrumbs?: DriveBreadcrumb[];
}

export interface DriveStorageQuota {
  limit: number;
  usage: number;
  usageInDrive: number;
  usageInTrash: number;
  user_email?: string | null;
  user_name?: string | null;
  user_photo?: string | null;
}

export interface DriveUploadProgress {
  upload_id: string;
  filename: string;
  progress_percent: number;
  status: string;
  bytes_uploaded: number;
  total_bytes: number;
  drive_file_id?: string;
  torrent_hash?: string;
  file_path?: string;
}

export interface DriveDownloadProgress {
  task_id: string;
  file_id: string;
  filename: string;
  progress_percent: number;
  status: "pending" | "downloading" | "completed" | "failed" | string;
  bytes_downloaded: number;
  total_bytes: number;
  speed_bytes_sec: number;
  destination_path: string;
  is_directory: boolean;
  auto_attach_reseed?: boolean;
  error?: string | null;
  created_at: number;
  completed_at?: number | null;
}

export interface DriveDownloadToServerItem {
  file_id: string;
  name: string;
  size?: number | null;
  mime_type?: string | null;
}

export interface DriveBreadcrumb {
  id: string;
  name: string;
}

export interface RcloneRemoteItem {
  name: string;
  type?: string | null;
}

export interface RcloneConfigResponse {
  configured: boolean;
  file_path?: string | null;
  file_size: number;
  modified_at?: number | null;
  remotes: string[];
  remotes_detail?: RcloneRemoteItem[];
  message?: string | null;
}

export interface RcloneUrlPayload {
  url: string;
}

export interface RcloneUploadProgress {
  upload_id: string;
  filename: string;
  remote: string;
  remote_path: string;
  target_spec: string;
  progress_percent: number;
  status: string;
  bytes_uploaded: number;
  total_bytes: number;
  speed_bytes_sec: number;
  torrent_hash?: string | null;
  file_path?: string | null;
  error?: string | null;
}

export interface RcloneFileItem {
  name: string;
  path: string;
  size: number;
  modified?: string | null;
  is_directory: boolean;
  mime_type?: string | null;
  id?: string | null;
}

export interface RcloneLinkResponse {
  url: string;
  remote: string;
  path: string;
}

export interface RcloneContentResponse {
  configured: boolean;
  content: string;
  file_path?: string | null;
  file_size: number;
}

export interface RcloneListResponse {
  remote: string;
  remote_type?: string | null;
  current_path: string;
  parent_path?: string | null;
  items: RcloneFileItem[];
}

export type SortDirection = "asc" | "desc";
export type TorrentFilter =
  | "all"
  | "downloading"
  | "completed"
  | "paused"
  | "active"
  | "inactive"
  | "stalled"
  | "error";

