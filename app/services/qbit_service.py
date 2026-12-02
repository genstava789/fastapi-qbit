import logging
import re
import threading
from typing import Any, Callable, Dict, List, Optional, Union
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse
import qbittorrentapi
from app.core.config import settings

logger = logging.getLogger(__name__)

_TRACKER_STATUS_LABELS: Dict[int, str] = {
    0: "Disabled",
    1: "Not contacted",
    2: "Working",
    3: "Updating",
    4: "Error",
}

_ERROR_STATES = {"error", "missingFiles"}
_TRACKER_DIAG_STATES = {"error", "missingFiles", "stalledDL", "metaDL"}
_SPECIAL_TRACKERS = {"** [DHT] **", "** [PeX] **", "** [LSD] **"}
_SECRET_QUERY_KEYS = {
    "passkey",
    "authkey",
    "torrent_pass",
    "token",
    "key",
    "secret",
    "apikey",
    "api_key",
    "auth",
    "pid",
    "uid",
}


def _get_field(t: Any, name: str, default: Any = None) -> Any:
    if isinstance(t, dict):
        return t.get(name, default)
    if hasattr(t, name):
        return getattr(t, name, default)
    if hasattr(t, "get") and callable(t.get):
        return t.get(name, default)
    return default


def _extract_int_field(t: Any, *field_names: str, default: int = 0) -> int:
    """Safely extracts an integer field from an object or dictionary, ignoring negative values."""
    for name in field_names:
        val = _get_field(t, name, None)
        if val is not None:
            try:
                ival = int(val)
                return ival if ival >= 0 else 0
            except (ValueError, TypeError):
                pass
    return default


def sanitize_tracker_url(url: Optional[str]) -> str:
    """Masks private tracker passkeys/tokens in announce URLs for safe API/UI display."""
    if not url:
        return ""
    if url in _SPECIAL_TRACKERS or not ("://" in url):
        return url
    try:
        parsed = urlparse(url)
        parts = parsed.path.split("/")
        masked_parts = []
        for seg in parts:
            if (
                seg
                and seg.lower() not in {"announce", "scrape", "a", "t"}
                and len(seg) >= 16
                and re.fullmatch(r"[A-Za-z0-9_\-\.]+", seg)
            ):
                masked_parts.append("***")
            else:
                masked_parts.append(seg)
        new_path = "/".join(masked_parts)

        new_query = parsed.query
        if parsed.query:
            q_pairs = parse_qsl(parsed.query, keep_blank_values=True)
            masked_q = []
            for k, v in q_pairs:
                if k.lower() in _SECRET_QUERY_KEYS or (len(v) >= 16 and re.fullmatch(r"[A-Za-z0-9_\-]+", v)):
                    masked_q.append((k, "***"))
                else:
                    masked_q.append((k, v))
            new_query = urlencode(masked_q)

        return urlunparse(
            (parsed.scheme, parsed.netloc, new_path, parsed.params, new_query, "")
        )
    except Exception:
        return url


def extract_tracker_host(url: Optional[str]) -> Optional[str]:
    """Extracts the hostname from a tracker URL, ignoring special DHT/PeX/LSD entries."""
    if not url or url in _SPECIAL_TRACKERS or "://" not in url:
        return None
    try:
        host = urlparse(url).hostname
        return host or None
    except Exception:
        return None


def validate_torrent_bytes(data: bytes) -> None:
    """Validates that raw bytes look like bencoded .torrent metainfo, not HTML/JSON/text."""
    if not data:
        raise ValueError("Torrent file is empty.")
    stripped = data.lstrip()
    if not stripped:
        raise ValueError("Torrent file is empty.")
    lower_prefix = stripped[:64].lower()
    if lower_prefix.startswith(b"<html") or lower_prefix.startswith(b"<!doctype") or lower_prefix.startswith(b"<"):
        raise ValueError(
            "Invalid .torrent payload: received HTML instead of a .torrent file "
            "(tracker login, cookies, or Cloudflare verification may be required)."
        )
    if lower_prefix.startswith(b"{") or lower_prefix.startswith(b"["):
        raise ValueError(
            "Invalid .torrent payload: received JSON response instead of a .torrent file."
        )
    if not data.startswith(b"d"):
        raise ValueError(
            "Invalid .torrent file: expected bencoded metainfo dictionary starting with 'd'."
        )


def is_add_torrent_success(result: Any) -> bool:
    """Evaluates whether qBittorrent torrents_add response indicates success.

    Handles string responses ('Ok.', 'Fails.'), TorrentsAddedMetadata objects,
    dictionaries, and string representations of TorrentsAddedMetadata.
    """
    if result is None:
        return False
    # If TorrentsAddedMetadata object
    if hasattr(result, "added_torrent_ids"):
        if len(result.added_torrent_ids) > 0:
            return True
        if getattr(result, "success_count", 0) > 0:
            return True
        return False
    if isinstance(result, dict):
        if len(result.get("added_torrent_ids", [])) > 0:
            return True
        if result.get("success_count", 0) > 0:
            return True
        return False
    s = str(result).strip()
    if not s:
        return False
    if "ok" in s.lower():
        return True
    if "torrentsaddedmetadata" in s.lower():
        # Check for explicit failure: success_count: 0 and empty added_torrent_ids
        if "'success_count': 0" in s and ("'added_torrent_ids': []" in s or "'added_torrent_ids': ()" in s):
            return False
        # If success_count >= 1 or added_torrent_ids has entries or failure_count: 0
        if "'success_count': 0" not in s or "'failure_count': 0" in s:
            return True
        return True
    return False



class QBitService:
    def __init__(self) -> None:
        self._client: Optional[qbittorrentapi.Client] = None
        self._lock = threading.Lock()

    def get_client(self) -> qbittorrentapi.Client:
        """Returns an authenticated qbittorrent-api client instance in a thread-safe manner."""
        with self._lock:
            if self._client is None:
                self._client = qbittorrentapi.Client(
                    host=settings.qbit_base_url,
                    username=settings.QBIT_USERNAME,
                    password=settings.QBIT_PASSWORD,
                    VERIFY_WEBUI_CERTIFICATE=settings.QBIT_VERIFY_WEBUI_CERTIFICATE,
                )
                try:
                    self._client.auth_log_in()
                except qbittorrentapi.LoginFailed as e:
                    logger.error(f"qBittorrent login failed: {e}")
                    raise RuntimeError(f"qBittorrent authentication failed: {e}")
                except Exception as e:
                    logger.warning(f"Connection test info: {e}")
            elif not getattr(self._client, "is_logged_in", False):
                try:
                    self._client.auth_log_in()
                except Exception as e:
                    logger.warning(f"Session re-login info: {e}")

            return self._client

    def _execute_with_retry(self, action_func: Callable[[qbittorrentapi.Client], Any]) -> Any:
        """Executes a qBittorrent client action with automatic single re-auth on 401/403."""
        client = self.get_client()
        try:
            return action_func(client)
        except (qbittorrentapi.Forbidden, qbittorrentapi.Unauthorized401Error) as e:
            logger.warning(f"qBittorrent returned auth error ({e}), re-authenticating and retrying...")
            with self._lock:
                try:
                    client.auth_log_in()
                except Exception as reauth_err:
                    logger.error(f"Failed to re-authenticate: {reauth_err}")
                    raise
            return action_func(client)

    def check_connection(self) -> tuple[bool, Optional[str]]:
        """Checks if qBittorrent daemon is reachable and returns version."""
        try:
            client = self.get_client()
            version = client.app.version
            return True, version
        except Exception as e:
            logger.error(f"Failed to connect to qBittorrent: {e}")
            return False, None

    def add_magnet(
        self,
        magnet_url: str,
        save_path: Optional[str] = None,
        category: Optional[str] = None,
        is_paused: bool = False,
        tags: Optional[List[str]] = None,
        skip_checking: bool = False,
        auto_tmm: Optional[bool] = None,
    ) -> Any:
        """Adds a torrent via magnet link to qBittorrent."""
        target_path = save_path or settings.DEFAULT_SAVE_PATH

        kwargs: Dict[str, Any] = {
            "urls": magnet_url,
            "save_path": target_path,
            "category": category,
            "is_paused": is_paused,
            "tags": ",".join(tags) if tags else None,
        }
        if skip_checking:
            kwargs["is_skip_checking"] = True
        if auto_tmm is not None:
            kwargs["use_auto_torrent_management"] = auto_tmm

        return self._execute_with_retry(lambda client: client.torrents_add(**kwargs))

    def add_torrent_file(
        self,
        torrent_file_bytes: bytes,
        save_path: Optional[str] = None,
        category: Optional[str] = None,
        is_paused: bool = False,
        tags: Optional[List[str]] = None,
        skip_checking: bool = False,
        auto_tmm: Optional[bool] = None,
    ) -> Any:
        """Adds a torrent from a .torrent file bytes to qBittorrent."""
        validate_torrent_bytes(torrent_file_bytes)
        target_path = save_path or settings.DEFAULT_SAVE_PATH

        kwargs: Dict[str, Any] = {
            "torrent_files": torrent_file_bytes,
            "save_path": target_path,
            "category": category,
            "is_paused": is_paused,
            "tags": ",".join(tags) if tags else None,
        }
        if skip_checking:
            kwargs["is_skip_checking"] = True
        if auto_tmm is not None:
            kwargs["use_auto_torrent_management"] = auto_tmm

        return self._execute_with_retry(lambda client: client.torrents_add(**kwargs))

    def _fetch_recent_error_logs(self, client: qbittorrentapi.Client) -> List[str]:
        """Fetches recent critical/warning log messages from qBittorrent to diagnose torrent errors."""
        try:
            log_ns = getattr(client, "log", None)
            if log_ns is None or not callable(getattr(log_ns, "main", None)):
                return []
            entries = log_ns.main(last_known_id=-1) or []
            messages: List[str] = []
            # Iterate newest first over the most recent entries
            for entry in reversed(list(entries)[-100:]):
                msg = str(_get_field(entry, "message", "") or "").strip()
                msg_type = _get_field(entry, "type", 0)
                if msg and msg_type in (4, 8):
                    messages.append(msg)
            return messages
        except Exception as e:
            logger.debug(f"Could not read qBittorrent main log: {e}")
            return []

    def _fetch_trackers(self, client: qbittorrentapi.Client, torrent_hash: str) -> List[Dict[str, Any]]:
        """Fetches and sanitizes tracker entries for a torrent."""
        try:
            fn = getattr(client, "torrents_trackers", None)
            if not callable(fn):
                return []
            raw_trackers = fn(torrent_hash=torrent_hash) or []
        except Exception as e:
            logger.debug(f"Could not fetch trackers for {torrent_hash}: {e}")
            return []

        trackers: List[Dict[str, Any]] = []
        for tr in raw_trackers:
            raw_url = str(_get_field(tr, "url", "") or "")
            if raw_url in _SPECIAL_TRACKERS:
                continue
            status_code = _extract_int_field(tr, "status", default=0)
            trackers.append(
                {
                    "url": sanitize_tracker_url(raw_url),
                    "host": extract_tracker_host(raw_url),
                    "status": status_code,
                    "status_label": _TRACKER_STATUS_LABELS.get(status_code, f"Status {status_code}"),
                    "msg": str(_get_field(tr, "msg", "") or "").strip(),
                    "num_peers": _extract_int_field(tr, "num_peers"),
                    "num_seeds": _extract_int_field(tr, "num_seeds"),
                    "num_leeches": _extract_int_field(tr, "num_leeches", "num_leechs"),
                    "tier": _extract_int_field(tr, "tier"),
                }
            )
        return trackers

    def _resolve_error_message(
        self,
        state: str,
        name: str,
        torrent_hash: str,
        trackers: Optional[List[Dict[str, Any]]],
        recent_error_logs: List[str],
    ) -> Optional[str]:
        """Determines the clearest human-readable error message from logs and trackers."""
        if state in _ERROR_STATES and recent_error_logs:
            short_hash = torrent_hash[:6].lower()
            for msg in recent_error_logs:
                if (name and name in msg) or (short_hash and short_hash in msg.lower()):
                    # Trim verbose prefix if present
                    reason_match = re.search(r'Reason:\s*"(.+?)"\s*$', msg)
                    if reason_match:
                        return reason_match.group(1)
                    return msg

        if trackers:
            # Prefer explicit failing tracker (status == 4) or non-empty tracker message
            for tr in trackers:
                if tr.get("status") == 4 and tr.get("msg"):
                    host = tr.get("host") or "Tracker"
                    return f"{host}: {tr['msg']}"
            for tr in trackers:
                if tr.get("status") == 4:
                    host = tr.get("host") or "Tracker"
                    return f"{host}: Tracker returned an error"
            if state in _TRACKER_DIAG_STATES:
                for tr in trackers:
                    if tr.get("msg"):
                        host = tr.get("host") or "Tracker"
                        return f"{host}: {tr['msg']}"

        if state == "missingFiles":
            return "Missing files on disk (check save path or run Recheck)."
        if state == "error":
            return "Torrent stopped with an error (check storage permissions, disk space, or tracker status)."
        return None

    def _build_torrent_dict(
        self,
        t: Any,
        client: qbittorrentapi.Client,
        recent_error_logs: List[str],
        include_details: bool = False,
    ) -> Dict[str, Any]:
        """Normalizes a qBittorrent torrent object/dict into API response format."""
        raw_ratio = _get_field(t, "ratio", None)
        parsed_ratio = None
        if raw_ratio is not None and isinstance(raw_ratio, (int, float)):
            if 0 <= raw_ratio < 999:
                parsed_ratio = round(float(raw_ratio), 2)

        t_hash = str(_get_field(t, "hash", ""))
        t_name = str(_get_field(t, "name", ""))
        t_state = str(_get_field(t, "state", ""))
        t_progress = float(_get_field(t, "progress", 0) or 0)
        t_tracker = _get_field(t, "tracker", None)
        t_reannounce = _get_field(t, "reannounce_in", None)
        if t_reannounce is not None:
            try:
                t_reannounce = int(t_reannounce)
                if t_reannounce < 0:
                    t_reannounce = None
            except (ValueError, TypeError):
                t_reannounce = None

        trackers: Optional[List[Dict[str, Any]]] = None
        if include_details or t_state in _TRACKER_DIAG_STATES:
            trackers = self._fetch_trackers(client, t_hash)

        tracker_host = extract_tracker_host(t_tracker)
        if not tracker_host and trackers:
            tracker_host = next((tr["host"] for tr in trackers if tr.get("host")), None)

        error_message = self._resolve_error_message(
            state=t_state,
            name=t_name,
            torrent_hash=t_hash,
            trackers=trackers,
            recent_error_logs=recent_error_logs,
        )

        item: Dict[str, Any] = {
            "hash": t_hash,
            "name": t_name,
            "state": t_state,
            "progress": round(t_progress * 100, 2),
            "total_size": int(_get_field(t, "total_size", 0) or 0),
            "downloaded": int(_get_field(t, "downloaded", 0) or 0),
            "uploaded": int(_get_field(t, "uploaded", 0) or 0),
            "download_speed": int(_get_field(t, "dlspeed", 0) or 0),
            "upload_speed": int(_get_field(t, "upspeed", 0) or 0),
            "eta": int(_get_field(t, "eta", 0) or 0),
            "save_path": str(_get_field(t, "save_path", "") or ""),
            "content_path": _get_field(t, "content_path", None),
            "ratio": parsed_ratio,
            "num_seeds": _extract_int_field(t, "num_seeds", "seeds"),
            "num_complete": _extract_int_field(t, "num_complete"),
            "num_leechs": _extract_int_field(t, "num_leechs", "num_leeches", "leechs", "peers"),
            "num_incomplete": _extract_int_field(t, "num_incomplete"),
            "added_on": _extract_int_field(t, "added_on"),
            "is_private": bool(_get_field(t, "private", False)),
            "tracker_host": tracker_host,
            "force_start": bool(_get_field(t, "force_start", False)),
            "reannounce_in": t_reannounce,
            "error_message": error_message,
        }

        if include_details:
            comment = str(_get_field(t, "comment", "") or "").strip() or None
            created_by = str(_get_field(t, "created_by", "") or "").strip() or None
            item["comment"] = comment
            item["created_by"] = created_by
            item["trackers"] = trackers or []

        return item

    def list_torrents(
        self,
        status_filter: Optional[str] = None,
        category: Optional[str] = None,
        tag: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Retrieves list of torrents from qBittorrent."""
        def _fetch(client: qbittorrentapi.Client) -> List[Dict[str, Any]]:
            torrents = client.torrents_info(
                status_filter=status_filter,
                category=category,
                tag=tag,
            )
            has_errors = any(
                str(_get_field(t, "state", "")) in _ERROR_STATES
                for t in torrents
            )
            recent_error_logs = self._fetch_recent_error_logs(client) if has_errors else []
            return [
                self._build_torrent_dict(t, client, recent_error_logs, include_details=False)
                for t in torrents
            ]

        return self._execute_with_retry(_fetch)

    def get_torrent(self, torrent_hash: str) -> Optional[Dict[str, Any]]:
        """Gets detailed info for a single torrent by hash."""
        def _fetch(client: qbittorrentapi.Client) -> Optional[Dict[str, Any]]:
            results = client.torrents_info(torrent_hashes=torrent_hash)
            if not results:
                return None
            t = results[0]
            t_state = str(_get_field(t, "state", ""))
            recent_error_logs = (
                self._fetch_recent_error_logs(client) if t_state in _ERROR_STATES else []
            )
            return self._build_torrent_dict(t, client, recent_error_logs, include_details=True)

        return self._execute_with_retry(_fetch)

    def pause_torrent(self, torrent_hash: Union[str, List[str]]) -> None:
        self._execute_with_retry(lambda client: client.torrents_pause(torrent_hashes=torrent_hash))

    def resume_torrent(self, torrent_hash: Union[str, List[str]]) -> None:
        self._execute_with_retry(lambda client: client.torrents_resume(torrent_hashes=torrent_hash))

    def reannounce_torrent(self, torrent_hash: Union[str, List[str]]) -> None:
        """Forces immediate tracker re-announce for one or more torrents."""
        self._execute_with_retry(lambda client: client.torrents_reannounce(torrent_hashes=torrent_hash))

    def recheck_torrent(self, torrent_hash: Union[str, List[str]]) -> None:
        """Triggers local file hash recheck for one or more torrents."""
        self._execute_with_retry(lambda client: client.torrents_recheck(torrent_hashes=torrent_hash))

    def set_force_start(self, torrent_hash: Union[str, List[str]], enable: bool = True) -> None:
        """Enables or disables Force Start on one or more torrents."""
        self._execute_with_retry(
            lambda client: client.torrents_set_force_start(enable=enable, torrent_hashes=torrent_hash)
        )

    def delete_torrent(self, torrent_hash: Union[str, List[str]], delete_files: bool = False) -> None:
        def _delete_action(client: qbittorrentapi.Client) -> None:
            # If the torrent is actively seeding or downloading, pause first
            # so libtorrent flushes/releases any locked file descriptors
            try:
                client.torrents_pause(torrent_hashes=torrent_hash)
            except Exception as e:
                logger.debug(f"Pre-delete pause ignored or failed: {e}")
            client.torrents_delete(torrent_hashes=torrent_hash, delete_files=delete_files)

        self._execute_with_retry(_delete_action)

    def export_torrent_file(self, torrent_hash: str) -> bytes:
        """Exports the .torrent file data for a given torrent hash."""
        return self._execute_with_retry(lambda client: client.torrents_export(torrent_hash=torrent_hash))

    def add_trackers(self, torrent_hash: str, trackers: List[str]) -> None:
        """Adds trackers to an existing torrent."""
        self._execute_with_retry(
            lambda client: client.torrents_add_trackers(torrent_hash=torrent_hash, urls=trackers)
        )

    def get_transfer_info(self) -> Dict[str, Any]:
        """Retrieves global transfer statistics (speeds, total data transferred, etc.)."""
        try:
            client = self.get_client()
            info = client.transfer_info()
            return dict(info) if info else {}
        except Exception as e:
            logger.warning(f"Failed to fetch transfer info: {e}")
            return {}

    def get_network_status(self) -> Dict[str, Any]:
        """Retrieves qBittorrent peer connectivity, port, and connection limit settings."""
        def _fetch(client: qbittorrentapi.Client) -> Dict[str, Any]:
            transfer = dict(client.transfer_info() or {})
            prefs = dict(client.app_preferences() or {})
            return {
                "connection_status": str(transfer.get("connection_status") or "unknown"),
                "dht_nodes": _extract_int_field(transfer, "dht_nodes"),
                "last_external_address_v4": transfer.get("last_external_address_v4") or None,
                "listen_port": _extract_int_field(prefs, "listen_port", default=51007),
                "announce_port": _extract_int_field(prefs, "announce_port", default=0),
                "announce_ip": str(prefs.get("announce_ip") or ""),
                "random_port": bool(prefs.get("random_port", False)),
                "upnp": bool(prefs.get("upnp", False)),
                "max_connec": _extract_int_field(prefs, "max_connec", default=500),
                "max_connec_per_torrent": _extract_int_field(prefs, "max_connec_per_torrent", default=100),
                "max_uploads": _extract_int_field(prefs, "max_uploads", default=20),
                "max_uploads_per_torrent": _extract_int_field(prefs, "max_uploads_per_torrent", default=4),
                "connection_speed": _extract_int_field(prefs, "connection_speed", default=30),
            }

        return self._execute_with_retry(_fetch)

    def update_network_settings(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        """Updates qBittorrent port and peer connection preferences and returns the refreshed state."""
        allowed_keys = {
            "listen_port",
            "announce_port",
            "announce_ip",
            "random_port",
            "upnp",
            "max_connec",
            "max_connec_per_torrent",
            "max_uploads",
            "max_uploads_per_torrent",
            "connection_speed",
        }
        payload = {k: v for k, v in updates.items() if k in allowed_keys and v is not None}
        if payload:
            self._execute_with_retry(lambda client: client.app_set_preferences(payload))
        return self.get_network_status()


qbit_service = QBitService()

