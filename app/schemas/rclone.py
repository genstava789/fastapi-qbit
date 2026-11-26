from typing import List, Optional
from pydantic import BaseModel, Field


class RcloneRemoteItem(BaseModel):
    name: str = Field(..., description="Remote name without trailing colon")
    type: Optional[str] = Field(default=None, description="Remote storage backend type, e.g. drive, s3, mega")


class RcloneConfigResponse(BaseModel):
    configured: bool = Field(..., description="Whether a valid rclone configuration exists")
    file_path: Optional[str] = Field(default=None, description="File path of rclone.conf on the system")
    file_size: int = Field(default=0, description="Size of rclone.conf in bytes")
    modified_at: Optional[float] = Field(default=None, description="Timestamp when rclone.conf was last modified")
    remotes: List[str] = Field(default_factory=list, description="List of configured remote names")
    remotes_detail: List[RcloneRemoteItem] = Field(default_factory=list, description="Detailed list of remotes with their types")
    message: Optional[str] = Field(default=None, description="Status or error message")


class RcloneUrlRequest(BaseModel):
    url: str = Field(..., min_length=1, description="Raw GitHub, Gist, or direct URL containing rclone.conf content")


class RcloneContentRequest(BaseModel):
    content: str = Field(..., min_length=1, description="Raw rclone.conf INI configuration content")


class RcloneContentResponse(BaseModel):
    configured: bool
    content: str = ""
    file_path: Optional[str] = None
    file_size: int = 0


class RcloneUploadRequest(BaseModel):
    remote: str = Field(..., min_length=1, description="Target rclone remote name")
    remote_path: str = Field(default="", description="Target folder path inside the rclone remote")
    file_path: Optional[str] = Field(default=None, description="Local file or folder path on the server")
    torrent_hash: Optional[str] = Field(default=None, description="Optional qBittorrent torrent hash")


class RcloneUploadProgress(BaseModel):
    upload_id: str
    filename: str
    remote: str
    remote_path: str
    target_spec: str
    progress_percent: float
    status: str
    bytes_uploaded: int
    total_bytes: int
    speed_bytes_sec: float = 0.0
    torrent_hash: Optional[str] = None
    file_path: Optional[str] = None
    error: Optional[str] = None


class RcloneFileItem(BaseModel):
    name: str
    path: str
    size: int = 0
    modified: Optional[str] = None
    is_directory: bool = False
    mime_type: Optional[str] = None
    id: Optional[str] = None


class RcloneLinkResponse(BaseModel):
    url: str
    remote: str
    path: str


class RcloneListResponse(BaseModel):
    remote: str
    remote_type: Optional[str] = None
    current_path: str = ""
    parent_path: Optional[str] = None
    items: List[RcloneFileItem] = Field(default_factory=list)


class RcloneMkdirRequest(BaseModel):
    remote: str = Field(..., min_length=1, description="Target rclone remote name")
    path: str = Field(..., min_length=1, description="Folder path to create inside the remote")
