import configparser
from dataclasses import dataclass
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse
import uuid

import httpx

from app.core.config import settings
from app.schemas.rclone import (
    RcloneConfigResponse,
    RcloneFileItem,
    RcloneListResponse,
    RcloneRemoteItem,
)

logger = logging.getLogger(__name__)


@dataclass
class RcloneUploadState:
    upload_id: str
    filename: str
    file_path: str
    remote: str
    remote_path: str
    target_spec: str
    status: str = "pending"
    progress_percent: float = 0.0
    bytes_uploaded: int = 0
    total_bytes: int = 0
    speed_bytes_sec: float = 0.0
    error: Optional[str] = None
    torrent_hash: Optional[str] = None


def normalize_rclone_url(url: str) -> str:
    """Normalizes GitHub and Gist URLs to their raw plaintext counterparts."""
    clean_url = url.strip()
    parsed = urlparse(clean_url)
    netloc = parsed.netloc.lower()
    path = parsed.path

    # GitHub blob to raw: github.com/{user}/{repo}/blob/{branch}/{file_path}
    if "github.com" in netloc and "/blob/" in path:
        parts = path.strip("/").split("/")
        if len(parts) >= 4 and parts[2] == "blob":
            user = parts[0]
            repo = parts[1]
            branch = parts[3]
            subpath = "/".join(parts[4:])
            return f"https://raw.githubusercontent.com/{user}/{repo}/{branch}/{subpath}"

    # GitHub Gist to raw: gist.github.com/{user}/{gist_id}
    if "gist.github.com" in netloc:
        parts = path.strip("/").split("/")
        if len(parts) >= 2 and "raw" not in parts:
            user = parts[0]
            gist_id = parts[1]
            return f"https://gist.githubusercontent.com/{user}/{gist_id}/raw"

    return clean_url


def parse_rclone_remotes(content: str) -> Tuple[List[str], List[RcloneRemoteItem]]:
    """Parses remotes and their types from rclone.conf INI-style content."""
    remotes: List[str] = []
    remotes_detail: List[RcloneRemoteItem] = []

    # First attempt: configparser
    try:
        parser = configparser.ConfigParser(interpolation=None, strict=False)
        parser.read_string(content)
        for section in parser.sections():
            remote_type = parser.get(section, "type", fallback=None)
            remotes.append(section)
            remotes_detail.append(RcloneRemoteItem(name=section, type=remote_type))
        if remotes:
            return remotes, remotes_detail
    except Exception as exc:
        logger.debug(f"ConfigParser fallback due to: {exc}")

    # Fallback: regex parsing
    current_remote: Optional[str] = None
    current_type: Optional[str] = None

    for line in content.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue

        section_match = re.match(r"^\[([^\]]+)\]$", line)
        if section_match:
            if current_remote:
                remotes.append(current_remote)
                remotes_detail.append(RcloneRemoteItem(name=current_remote, type=current_type))
            current_remote = section_match.group(1).strip()
            current_type = None
            continue

        if current_remote and not current_type:
            type_match = re.match(r"^type\s*=\s*(.+)$", line, re.IGNORECASE)
            if type_match:
                current_type = type_match.group(1).strip()

    if current_remote:
        remotes.append(current_remote)
        remotes_detail.append(RcloneRemoteItem(name=current_remote, type=current_type))

    return remotes, remotes_detail


def validate_rclone_content(content: str) -> None:
    """Validates that content looks like an rclone configuration."""
    if not content or not content.strip():
        raise ValueError("Isi konfigurasi rclone kosong.")

    lower = content.lower()
    if "<!doctype html" in lower or "<html" in lower:
        raise ValueError("URL menghasilkan halaman HTML, bukan file teks mentah rclone.conf.")

    # Check for at least one remote section or key=value pair
    if not re.search(r"\[.+\]", content) and not re.search(r"^\s*[a-zA-Z0-9_-]+\s*=", content, re.MULTILINE):
        raise ValueError("Format file tidak valid untuk rclone.conf (tidak ditemukan section [remote]).")


class RcloneService:
    """Service to handle rclone configuration storage, synchronization, uploads, and remote browsing."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._uploads: Dict[str, RcloneUploadState] = {}
        self._runtime_source_sig: Optional[Tuple[str, float, int]] = None

    def get_config_path(self) -> str:
        """Returns the primary target file path for rclone.conf."""
        path = os.getenv("RCLONE_CONFIG_FILE", getattr(settings, "RCLONE_CONFIG_FILE", "rclone.conf"))
        if not os.path.isabs(path):
            path = os.path.abspath(path)
        return path

    def _sync_to_system_locations(self, content: str) -> None:
        """Attempts to sync rclone.conf to standard user/system paths if accessible."""
        candidate_dirs = [
            os.path.expanduser("~/.config/rclone"),
            "/home/boxd/.config/rclone",
        ]
        for cdir in candidate_dirs:
            try:
                os.makedirs(cdir, exist_ok=True)
                target = os.path.join(cdir, "rclone.conf")
                with open(target, "w", encoding="utf-8") as f:
                    f.write(content)
                if hasattr(os, "chmod"):
                    os.chmod(target, 0o600)
            except Exception as e:
                logger.debug(f"Could not sync rclone config to {cdir}: {e}")

    def _save_content(self, content: str) -> RcloneConfigResponse:
        """Saves content to disk, validates, syncs, and returns response."""
        validate_rclone_content(content)
        path = self.get_config_path()
        parent_dir = os.path.dirname(path)
        if parent_dir:
            os.makedirs(parent_dir, exist_ok=True)

        with self._lock:
            with open(path, "w", encoding="utf-8") as f:
                f.write(content)
            if hasattr(os, "chmod"):
                try:
                    os.chmod(path, 0o600)
                except Exception:
                    pass

            self._sync_to_system_locations(content)

        return self.get_config_status(message="Konfigurasi rclone berhasil disimpan.")

    def get_config_status(self, message: Optional[str] = None) -> RcloneConfigResponse:
        """Returns the current status of rclone.conf."""
        path = self.get_config_path()
        with self._lock:
            if not os.path.isfile(path) or os.path.getsize(path) == 0:
                # Check fallback candidate
                fallback = os.path.expanduser("~/.config/rclone/rclone.conf")
                if os.path.isfile(fallback) and os.path.getsize(fallback) > 0:
                    path = fallback
                else:
                    return RcloneConfigResponse(
                        configured=False,
                        file_path=path,
                        file_size=0,
                        modified_at=None,
                        remotes=[],
                        remotes_detail=[],
                        message=message,
                    )

            try:
                with open(path, "r", encoding="utf-8", errors="replace") as f:
                    content = f.read()
                stat = os.stat(path)
                remotes, remotes_detail = parse_rclone_remotes(content)
                return RcloneConfigResponse(
                    configured=bool(remotes),
                    file_path=path,
                    file_size=stat.st_size,
                    modified_at=stat.st_mtime,
                    remotes=remotes,
                    remotes_detail=remotes_detail,
                    message=message,
                )
            except Exception as exc:
                logger.warning(f"Error reading rclone config '{path}': {exc}")
                return RcloneConfigResponse(
                    configured=False,
                    file_path=path,
                    file_size=0,
                    modified_at=None,
                    remotes=[],
                    remotes_detail=[],
                    message=f"Gagal membaca konfigurasi: {exc}",
                )

    async def save_from_url(self, raw_url: str) -> RcloneConfigResponse:
        """Downloads rclone.conf from a raw GitHub/Gist URL and saves it."""
        normalized_url = normalize_rclone_url(raw_url)
        logger.info(f"Fetching rclone config from URL: {normalized_url}")

        async with httpx.AsyncClient(follow_redirects=True, timeout=25.0) as client:
            try:
                resp = await client.get(normalized_url)
            except Exception as exc:
                raise ValueError(f"Gagal mengunduh file dari URL: {exc}") from exc

            if resp.status_code != 200:
                raise ValueError(f"Gagal mengambil konfigurasi: HTTP {resp.status_code}")

            content = resp.text
            return self._save_content(content)

    def save_from_file_content(self, content: str) -> RcloneConfigResponse:
        """Saves uploaded rclone.conf content directly."""
        return self._save_content(content)

    def get_config_content(self) -> Dict[str, Any]:
        """Reads and returns the active rclone.conf raw text content."""
        status = self.get_config_status()
        if not status.file_path or not os.path.isfile(status.file_path) or status.file_size == 0:
            return {
                "configured": False,
                "content": "",
                "file_path": status.file_path,
                "file_size": 0,
            }
        with self._lock:
            with open(status.file_path, "r", encoding="utf-8", errors="replace") as f:
                content = f.read()
        return {
            "configured": status.configured,
            "content": content,
            "file_path": status.file_path,
            "file_size": status.file_size,
        }

    def delete_config(self) -> RcloneConfigResponse:
        """Deletes or empties rclone.conf."""
        path = self.get_config_path()
        with self._lock:
            if os.path.exists(path):
                try:
                    os.remove(path)
                except Exception as exc:
                    logger.warning(f"Error removing {path}: {exc}")
                    with open(path, "w", encoding="utf-8") as f:
                        f.write("")

            # Also clear system fallback
            fallback = os.path.expanduser("~/.config/rclone/rclone.conf")
            if os.path.exists(fallback):
                try:
                    os.remove(fallback)
                except Exception:
                    pass

        return RcloneConfigResponse(
            configured=False,
            file_path=path,
            file_size=0,
            modified_at=None,
            remotes=[],
            remotes_detail=[],
            message="Konfigurasi rclone berhasil dihapus.",
        )

    # ── Validation Helpers ───────────────────────────────────────────────────

    def _ensure_rclone_binary(self) -> str:
        """Ensure rclone binary is installed and return its path."""
        binary = shutil.which("rclone")
        if not binary:
            raise RuntimeError("Binary rclone tidak tersedia di server.")
        return binary

    def _resolve_active_config(self) -> Tuple[str, RcloneConfigResponse]:
        """Validate that rclone.conf exists and defines at least one remote."""
        status = self.get_config_status()
        if not status.configured or not status.remotes or not status.file_path:
            raise RuntimeError(
                "Konfigurasi rclone.conf belum tersedia atau belum memiliki remote. "
                "Silakan pasang rclone.conf di halaman Settings terlebih dahulu."
            )
        return self._ensure_writable_runtime_config(status.file_path), status

    def _ensure_writable_runtime_config(self, source_path: str) -> str:
        """Maintain a writable runtime copy of rclone.conf outside single-file Docker bind mounts.

        Rclone rewrites its config via rename() on OAuth token refresh, which fails with
        EBUSY on single-file Docker bind mounts and causes 10s+ retry stalls.
        """
        runtime_path = os.path.join(tempfile.gettempdir(), "qbit_rclone_runtime.conf")
        try:
            stat = os.stat(source_path)
            sig = (os.path.abspath(source_path), stat.st_mtime, stat.st_size)
            needs_refresh = (
                self._runtime_source_sig != sig
                or not os.path.exists(runtime_path)
                or os.path.getsize(runtime_path) == 0
            )
            if needs_refresh:
                with open(source_path, "r", encoding="utf-8", errors="replace") as src:
                    content = src.read()
                with open(runtime_path, "w", encoding="utf-8") as dst:
                    dst.write(content)
                if hasattr(os, "chmod"):
                    try:
                        os.chmod(runtime_path, 0o600)
                    except Exception:
                        pass
                self._runtime_source_sig = sig
            return runtime_path
        except Exception as exc:
            logger.debug(f"Could not prepare writable runtime rclone config: {exc}")
            return source_path

    def _validate_remote(self, remote: str, available_remotes: List[str]) -> str:
        """Validate remote name against active rclone.conf remotes and block injection."""
        clean = (remote or "").strip().rstrip(":")
        if not clean:
            raise ValueError("Nama remote rclone tidak boleh kosong.")
        if any(ch in clean for ch in ("/", "\\", ":", "\0", "\n", "\r")) or clean.startswith("-"):
            raise ValueError("Nama remote rclone tidak valid.")
        if clean not in available_remotes:
            raise ValueError(f"Remote '{clean}' tidak ditemukan pada rclone.conf yang aktif.")
        return clean

    def _sanitize_remote_path(self, remote_path: Optional[str]) -> str:
        """Normalize and safely validate a path inside an rclone remote."""
        raw = (remote_path or "").replace("\\", "/").strip()
        if any(ord(ch) < 32 for ch in raw):
            raise ValueError("Path remote mengandung karakter kontrol yang tidak valid.")
        parts = [p for p in raw.split("/") if p and p != "."]
        for part in parts:
            if part == ".." or part.startswith("-"):
                raise ValueError("Path remote tidak valid.")
        return "/".join(parts)

    def _build_remote_spec(self, remote: str, remote_path: str) -> str:
        return f"{remote}:{remote_path}" if remote_path else f"{remote}:"

    def _resolve_local_path(self, file_path: str = "", torrent_hash: Optional[str] = None) -> str:
        """Resolve a local file or directory path safely using existing Drive path resolution."""
        from app.services.gdrive_service import gdrive_service

        resolved = gdrive_service._normalize_file_path(file_path, torrent_hash=torrent_hash)
        if not resolved or not os.path.exists(resolved):
            raise FileNotFoundError(
                f"File atau folder lokal tidak ditemukan: '{file_path or torrent_hash}'."
            )
        return resolved

    def _get_path_size(self, path: str) -> int:
        if os.path.isfile(path):
            return os.path.getsize(path)
        total = 0
        for root, _, files in os.walk(path):
            for fname in files:
                fp = os.path.join(root, fname)
                try:
                    total += os.path.getsize(fp)
                except OSError:
                    pass
        return total

    # ── Upload Operations ────────────────────────────────────────────────────

    def start_upload(
        self,
        remote: str,
        remote_path: str = "",
        file_path: str = "",
        torrent_hash: Optional[str] = None,
    ) -> str:
        """Validate rclone config/remote and start a background rclone copy upload."""
        self._ensure_rclone_binary()
        conf_path, cfg_status = self._resolve_active_config()
        clean_remote = self._validate_remote(remote, cfg_status.remotes)
        clean_remote_path = self._sanitize_remote_path(remote_path)
        remote_type = next(
            (item.type for item in cfg_status.remotes_detail if item.name == clean_remote),
            None,
        )
        if remote_type and remote_type.lower() == "s3" and not clean_remote_path:
            raise ValueError(
                f"Remote S3 '{clean_remote}' memerlukan nama bucket/folder tujuan (misal: 'cloud'). "
                "Silakan pilih bucket atau folder tujuan terlebih dahulu."
            )
        resolved_local = self._resolve_local_path(file_path, torrent_hash=torrent_hash)

        filename = os.path.basename(resolved_local.rstrip("/\\")) or "upload"
        if os.path.isdir(resolved_local):
            dest_subpath = f"{clean_remote_path}/{filename}" if clean_remote_path else filename
        else:
            dest_subpath = clean_remote_path

        dest_spec = self._build_remote_spec(clean_remote, dest_subpath)
        total_bytes = self._get_path_size(resolved_local)
        upload_id = str(uuid.uuid4())

        state = RcloneUploadState(
            upload_id=upload_id,
            filename=filename,
            file_path=resolved_local,
            remote=clean_remote,
            remote_path=clean_remote_path,
            target_spec=dest_spec,
            status="uploading",
            total_bytes=total_bytes,
            torrent_hash=torrent_hash,
        )
        self._uploads[upload_id] = state

        thread = threading.Thread(
            target=self._upload_worker,
            args=(upload_id, conf_path),
            daemon=True,
        )
        thread.start()
        return upload_id

    def _upload_worker(self, upload_id: str, conf_path: str) -> None:
        state = self._uploads.get(upload_id)
        if not state:
            return

        cmd = [
            "rclone",
            "--config",
            conf_path,
            "copy",
            state.file_path,
            state.target_spec,
            "--use-json-log",
            "--stats",
            "1s",
            "--stats-log-level",
            "NOTICE",
            "-v",
        ]

        last_error: Optional[str] = None
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            assert proc.stderr is not None
            for raw_line in proc.stderr:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    if "error" in line.lower():
                        last_error = line
                    continue

                stats = entry.get("stats")
                if isinstance(stats, dict):
                    uploaded = int(stats.get("bytes") or 0)
                    total = int(stats.get("totalBytes") or state.total_bytes or 0)
                    speed = float(stats.get("speed") or 0.0)
                    if total > 0:
                        state.total_bytes = total
                        state.bytes_uploaded = min(total, uploaded)
                        state.progress_percent = round((state.bytes_uploaded / total) * 100, 2)
                    else:
                        state.bytes_uploaded = uploaded
                    state.speed_bytes_sec = speed

                if entry.get("level") == "error" and entry.get("msg"):
                    last_error = str(entry["msg"])

            ret = proc.wait()
            if ret == 0:
                state.bytes_uploaded = state.total_bytes
                state.progress_percent = 100.0
                state.speed_bytes_sec = 0.0
                state.status = "completed"
                logger.info(f"Rclone upload completed: {state.filename} -> {state.target_spec}")
            else:
                state.status = "failed"
                state.speed_bytes_sec = 0.0
                state.error = last_error or f"rclone copy exited with code {ret}"
                logger.error(f"Rclone upload failed for {state.filename}: {state.error}")
        except Exception as exc:
            state.status = "failed"
            state.speed_bytes_sec = 0.0
            state.error = str(exc)
            logger.error(f"Rclone upload worker error for {state.filename}: {exc}", exc_info=True)

    def _serialize_upload(self, s: RcloneUploadState) -> Dict[str, Any]:
        return {
            "upload_id": s.upload_id,
            "filename": s.filename,
            "remote": s.remote,
            "remote_path": s.remote_path,
            "target_spec": s.target_spec,
            "progress_percent": s.progress_percent,
            "status": s.status,
            "bytes_uploaded": s.bytes_uploaded,
            "total_bytes": s.total_bytes,
            "speed_bytes_sec": s.speed_bytes_sec,
            "torrent_hash": s.torrent_hash,
            "file_path": s.file_path,
            "error": s.error,
        }

    def get_upload_progress(self, upload_id: str) -> Optional[Dict[str, Any]]:
        state = self._uploads.get(upload_id)
        return self._serialize_upload(state) if state else None

    def get_all_uploads(self) -> List[Dict[str, Any]]:
        return [self._serialize_upload(s) for s in self._uploads.values()]

    def clear_completed_uploads(self) -> int:
        to_delete = [
            uid for uid, s in self._uploads.items() if s.status in ("completed", "failed")
        ]
        for uid in to_delete:
            del self._uploads[uid]
        return len(to_delete)

    # ── Remote Browsing & Direct Download ────────────────────────────────────

    def list_remote_files(
        self, remote: str, path: str = "", dirs_only: bool = False
    ) -> RcloneListResponse:
        """List files and folders inside a configured rclone remote."""
        self._ensure_rclone_binary()
        conf_path, cfg_status = self._resolve_active_config()
        clean_remote = self._validate_remote(remote, cfg_status.remotes)
        clean_path = self._sanitize_remote_path(path)
        remote_spec = self._build_remote_spec(clean_remote, clean_path)

        remote_type = next(
            (item.type for item in cfg_status.remotes_detail if item.name == clean_remote),
            None,
        )

        cmd = ["rclone", "--config", conf_path, "lsjson", remote_spec]
        if dirs_only:
            cmd.append("--dirs-only")

        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "").strip() or f"rclone lsjson exited with {proc.returncode}"
            raise ValueError(f"Gagal membaca isi remote '{remote_spec}': {err_msg}")

        try:
            raw_items = json.loads(proc.stdout or "[]")
        except json.JSONDecodeError as exc:
            raise ValueError(f"Respons JSON rclone tidak valid: {exc}") from exc

        items: List[RcloneFileItem] = []
        for entry in raw_items:
            if not isinstance(entry, dict):
                continue
            name = str(entry.get("Name") or entry.get("Path") or "").strip()
            if not name:
                continue
            is_dir = bool(entry.get("IsDir"))
            size_val = entry.get("Size")
            size = int(size_val) if isinstance(size_val, (int, float)) and size_val >= 0 else 0
            item_path = f"{clean_path}/{name}" if clean_path else name
            items.append(
                RcloneFileItem(
                    name=name,
                    path=item_path,
                    size=size,
                    modified=entry.get("ModTime"),
                    is_directory=is_dir,
                    mime_type=entry.get("MimeType"),
                    id=entry.get("ID"),
                )
            )

        items.sort(key=lambda it: (not it.is_directory, it.name.lower()))
        if not clean_path:
            parent_path: Optional[str] = None
        elif "/" in clean_path:
            parent_path = clean_path.rsplit("/", 1)[0]
        else:
            parent_path = ""

        return RcloneListResponse(
            remote=clean_remote,
            remote_type=remote_type,
            current_path=clean_path,
            parent_path=parent_path,
            items=items,
        )

    def create_remote_dir(self, remote: str, path: str) -> Dict[str, Any]:
        """Create a directory inside a configured rclone remote."""
        self._ensure_rclone_binary()
        conf_path, cfg_status = self._resolve_active_config()
        clean_remote = self._validate_remote(remote, cfg_status.remotes)
        clean_path = self._sanitize_remote_path(path)
        if not clean_path:
            raise ValueError("Path folder remote tidak boleh kosong.")

        remote_spec = self._build_remote_spec(clean_remote, clean_path)
        proc = subprocess.run(
            ["rclone", "--config", conf_path, "mkdir", remote_spec],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "").strip() or f"rclone mkdir exited with {proc.returncode}"
            raise ValueError(f"Gagal membuat folder '{remote_spec}': {err_msg}")

        return {"success": True, "remote": clean_remote, "path": clean_path}

    def get_remote_file_link(self, remote: str, path: str) -> Dict[str, str]:
        """Fetch a direct public/presigned URL for a remote file using `rclone link`."""
        self._ensure_rclone_binary()
        conf_path, cfg_status = self._resolve_active_config()
        clean_remote = self._validate_remote(remote, cfg_status.remotes)
        clean_path = self._sanitize_remote_path(path)
        if not clean_path:
            raise ValueError("Path file remote tidak boleh kosong.")

        remote_spec = self._build_remote_spec(clean_remote, clean_path)
        proc = subprocess.run(
            ["rclone", "--config", conf_path, "link", remote_spec],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
        )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "").strip() or f"rclone link exited with {proc.returncode}"
            raise ValueError(f"Gagal mendapatkan URL remote untuk '{remote_spec}': {err_msg}")

        lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
        url = next((ln for ln in reversed(lines) if ln.startswith("http://") or ln.startswith("https://")), "")
        if not url:
            raise ValueError(f"Remote '{clean_remote}' tidak mengembalikan URL yang valid.")

        return {"url": url, "remote": clean_remote, "path": clean_path}

    def get_remote_file_meta(self, remote: str, path: str) -> RcloneFileItem:
        """Inspect a single file on an rclone remote before streaming/downloading."""
        self._ensure_rclone_binary()
        conf_path, cfg_status = self._resolve_active_config()
        clean_remote = self._validate_remote(remote, cfg_status.remotes)
        clean_path = self._sanitize_remote_path(path)
        if not clean_path:
            raise ValueError("Path file remote tidak boleh kosong.")

        remote_spec = self._build_remote_spec(clean_remote, clean_path)
        proc = subprocess.run(
            ["rclone", "--config", conf_path, "lsjson", "--stat", remote_spec],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "").strip() or f"File tidak ditemukan: {remote_spec}"
            raise FileNotFoundError(err_msg)

        data = json.loads(proc.stdout or "{}")
        if not isinstance(data, dict) or not data.get("Name"):
            raise FileNotFoundError(f"File tidak ditemukan: {remote_spec}")
        if data.get("IsDir"):
            raise ValueError("Tidak dapat mengunduh direktori secara langsung.")

        size_val = data.get("Size")
        size = int(size_val) if isinstance(size_val, (int, float)) and size_val >= 0 else 0
        return RcloneFileItem(
            name=str(data["Name"]),
            path=clean_path,
            size=size,
            modified=data.get("ModTime"),
            is_directory=False,
            mime_type=data.get("MimeType") or "application/octet-stream",
        )

    def open_download_stream(
        self,
        remote: str,
        path: str,
        offset: Optional[int] = None,
        count: Optional[int] = None,
    ) -> subprocess.Popen[bytes]:
        """Open a streaming rclone cat subprocess for direct HTTP file downloads."""
        self._ensure_rclone_binary()
        conf_path, cfg_status = self._resolve_active_config()
        clean_remote = self._validate_remote(remote, cfg_status.remotes)
        clean_path = self._sanitize_remote_path(path)
        if not clean_path:
            raise ValueError("Path file remote tidak boleh kosong.")

        remote_spec = self._build_remote_spec(clean_remote, clean_path)
        cmd = ["rclone", "--config", conf_path, "cat"]
        if offset is not None and offset >= 0:
            cmd.extend(["--offset", str(offset)])
        if count is not None and count >= 0:
            cmd.extend(["--count", str(count)])
        cmd.append(remote_spec)

        return subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )


rclone_service = RcloneService()
