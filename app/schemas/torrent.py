from typing import List, Optional
from pydantic import BaseModel, Field, field_validator


class AddMagnetRequest(BaseModel):
    magnet_url: str = Field(
        ...,
        description="The magnet URI link (starts with magnet:?)",
        examples=["magnet:?xt=urn:btih:3b245504cf5f11bbdbe1201cea6a6bf45a004e6d&dn=ubuntu.iso"],
    )
    save_path: Optional[str] = Field(
        default=None,
        description="Custom directory path to save the download. Defaults to server setting if empty.",
    )
    category: Optional[str] = Field(
        default=None,
        description="Category name for organizing torrents.",
    )
    is_paused: bool = Field(
        default=False,
        description="Whether to add the torrent in paused state.",
    )
    tags: Optional[List[str]] = Field(
        default=None,
        description="Optional list of tags.",
    )
    skip_checking: bool = Field(
        default=False,
        description="Skip hash checking when seeding existing local files (re-seed mode).",
    )
    auto_tmm: Optional[bool] = Field(
        default=None,
        description="Control Automatic Torrent Management (set false for custom local re-seed save_path).",
    )

    @field_validator("magnet_url")
    @classmethod
    def validate_magnet(cls, v: str) -> str:
        trimmed = v.strip()
        if not trimmed.startswith("magnet:?"):
            raise ValueError("Invalid magnet URL: must start with 'magnet:?'")
        return trimmed


class TorrentTrackerResponse(BaseModel):
    url: str
    host: Optional[str] = None
    status: int = 0
    status_label: str = "Disabled"
    msg: str = ""
    num_peers: int = 0
    num_seeds: int = 0
    num_leeches: int = 0
    tier: int = 0


class TorrentItemResponse(BaseModel):
    hash: str
    name: str
    state: str
    progress: float
    total_size: int
    downloaded: int
    uploaded: int
    download_speed: int
    upload_speed: int
    eta: int
    save_path: str
    content_path: Optional[str] = None
    ratio: Optional[float] = None
    num_seeds: Optional[int] = 0
    num_complete: Optional[int] = 0
    num_leechs: Optional[int] = 0
    num_incomplete: Optional[int] = 0
    added_on: Optional[int] = 0
    is_private: bool = False
    tracker_host: Optional[str] = None
    force_start: bool = False
    reannounce_in: Optional[int] = None
    error_message: Optional[str] = None
    comment: Optional[str] = None
    created_by: Optional[str] = None
    trackers: Optional[List[TorrentTrackerResponse]] = None


class ForceStartRequest(BaseModel):
    enable: bool = Field(default=True, description="Enable or disable Force Start.")


class TorrentActionResponse(BaseModel):
    success: bool
    message: str
    data: Optional[dict] = None


class BulkDeleteTorrentsRequest(BaseModel):
    hashes: List[str] = Field(..., min_length=1, description="List of torrent hashes to delete.")
    delete_files: bool = Field(default=False, description="Whether to also delete downloaded files on disk.")


class BulkActionRequest(BaseModel):
    hashes: List[str] = Field(..., min_length=1, description="List of torrent hashes to pause or resume.")


class HealthResponse(BaseModel):
    status: str
    app_version: str
    qbittorrent_connected: bool
    qbittorrent_version: Optional[str] = None
    storage_writable: bool = True
    storage_error: Optional[str] = None


class SystemStatsResponse(BaseModel):
    hostname: str
    os_name: str
    architecture: str
    active_user: str
    cpu_percent: float
    cpu_cores: int
    ram_used_bytes: int
    ram_total_bytes: int
    ram_percent: float
    disk_path: str
    disk_free_bytes: int
    disk_used_bytes: int
    disk_total_bytes: int
    disk_percent: float
    uptime_seconds: int
    public_ip: Optional[str] = None
    default_save_path: Optional[str] = None
    disk_writable: bool = True
    disk_error: Optional[str] = None


class ServerPathItem(BaseModel):
    name: str
    path: str


class ServerFileItem(BaseModel):
    name: str
    path: str
    size: int
    modified: float


class ServerPathsResponse(BaseModel):
    current_path: str
    parent_path: Optional[str] = None
    directories: List[ServerPathItem]
    files: List[ServerFileItem] = []


class LocalFileItem(BaseModel):
    name: str
    path: str
    size: int
    modified: float
    is_directory: bool
    parent_path: str
    torrent_hash: Optional[str] = None


class LocalFilesResponse(BaseModel):
    root_path: str
    files: List[LocalFileItem]


class RenameFileRequest(BaseModel):
    path: str = Field(..., description="Absolute path of the file or directory to rename.")
    new_name: str = Field(
        ...,
        min_length=1,
        max_length=255,
        description="New filename or folder name (name only, without path separators).",
    )


class RenameFileResponse(BaseModel):
    success: bool
    message: str
    old_path: str
    new_path: str


class QbitNetworkStatusResponse(BaseModel):
    connection_status: str = "unknown"
    dht_nodes: int = 0
    last_external_address_v4: Optional[str] = None
    listen_port: int = 51007
    announce_port: int = 0
    announce_ip: str = ""
    random_port: bool = False
    upnp: bool = False
    max_connec: int = 500
    max_connec_per_torrent: int = 100
    max_uploads: int = 20
    max_uploads_per_torrent: int = 4
    connection_speed: int = 30


class QbitNetworkSettingsRequest(BaseModel):
    listen_port: Optional[int] = Field(default=None, ge=1024, le=65535)
    announce_port: Optional[int] = Field(default=None, ge=0, le=65535)
    announce_ip: Optional[str] = Field(default=None, max_length=255)
    random_port: Optional[bool] = None
    upnp: Optional[bool] = None
    max_connec: Optional[int] = Field(default=None, ge=10, le=10000)
    max_connec_per_torrent: Optional[int] = Field(default=None, ge=5, le=2000)
    max_uploads: Optional[int] = Field(default=None, ge=1, le=1000)
    max_uploads_per_torrent: Optional[int] = Field(default=None, ge=1, le=500)
    connection_speed: Optional[int] = Field(default=None, ge=1, le=500)
