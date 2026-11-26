import logging
import re
from typing import List, Optional
from urllib.parse import quote

from fastapi import APIRouter, File, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import StreamingResponse

from app.schemas.rclone import (
    RcloneConfigResponse,
    RcloneContentRequest,
    RcloneContentResponse,
    RcloneLinkResponse,
    RcloneListResponse,
    RcloneMkdirRequest,
    RcloneUploadProgress,
    RcloneUploadRequest,
    RcloneUrlRequest,
)
from app.services.rclone_service import rclone_service

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get(
    "/config",
    response_model=RcloneConfigResponse,
    summary="Get Rclone Configuration Status",
    description="Returns metadata about the active rclone.conf file and its configured remotes.",
)
def get_rclone_config():
    return rclone_service.get_config_status()


@router.post(
    "/config/url",
    response_model=RcloneConfigResponse,
    summary="Save Rclone Configuration from URL",
    description="Downloads rclone.conf from a raw GitHub or Gist URL and persists it.",
)
async def save_rclone_config_from_url(payload: RcloneUrlRequest):
    try:
        return await rclone_service.save_from_url(payload.url)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        logger.error(f"Failed to fetch rclone config from url: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Terjadi kesalahan saat memproses URL: {exc}",
        ) from exc


@router.post(
    "/config/upload",
    response_model=RcloneConfigResponse,
    summary="Upload Rclone Configuration File",
    description="Uploads a local rclone.conf file and persists it to the server.",
)
async def upload_rclone_config_file(file: UploadFile = File(...)):
    try:
        contents = await file.read()
        try:
            text = contents.decode("utf-8")
        except UnicodeDecodeError:
            text = contents.decode("latin-1", errors="replace")

        return rclone_service.save_from_file_content(text)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        logger.error(f"Failed to upload rclone config file: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal mengunggah file rclone.conf: {exc}",
        ) from exc


@router.delete(
    "/config",
    response_model=RcloneConfigResponse,
    summary="Delete Rclone Configuration",
    description="Removes the current rclone.conf file.",
)
def delete_rclone_config():
    return rclone_service.delete_config()


@router.get(
    "/config/content",
    response_model=RcloneContentResponse,
    summary="Get Rclone Configuration Raw Content",
    description="Returns the raw text contents of the active rclone.conf file for preview and editing.",
)
def get_rclone_config_content():
    return rclone_service.get_config_content()


@router.put(
    "/config/content",
    response_model=RcloneConfigResponse,
    summary="Update Rclone Configuration Raw Content",
    description="Validates and saves edited rclone.conf raw text content directly to the server.",
)
def update_rclone_config_content(payload: RcloneContentRequest):
    try:
        return rclone_service.save_from_file_content(payload.content)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        logger.error(f"Failed to save rclone config content: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal menyimpan konfigurasi rclone: {exc}",
        ) from exc


# ── Upload to Rclone Remote ───────────────────────────────────────────────


@router.post(
    "/upload",
    summary="Start Rclone Upload",
    description="Start a background rclone copy upload from local server storage to a configured rclone remote.",
)
def start_rclone_upload(payload: RcloneUploadRequest):
    if not payload.file_path and not payload.torrent_hash:
        raise HTTPException(
            status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
            detail="Either 'file_path' or 'torrent_hash' must be provided.",
        )
    try:
        upload_id = rclone_service.start_upload(
            remote=payload.remote,
            remote_path=payload.remote_path,
            file_path=payload.file_path or "",
            torrent_hash=payload.torrent_hash,
        )
        return {"success": True, "upload_id": upload_id, "message": "Rclone upload started."}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_412_PRECONDITION_FAILED, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Failed to start rclone upload: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to start rclone upload: {exc}",
        ) from exc


@router.get(
    "/uploads",
    response_model=List[RcloneUploadProgress],
    summary="List Rclone Uploads",
    description="List all active and completed rclone uploads with progress.",
)
def list_rclone_uploads():
    return rclone_service.get_all_uploads()


@router.get(
    "/upload/{upload_id}/progress",
    response_model=RcloneUploadProgress,
    summary="Get Rclone Upload Progress",
)
def get_rclone_upload_progress(upload_id: str):
    progress = rclone_service.get_upload_progress(upload_id)
    if not progress:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Rclone upload '{upload_id}' not found.",
        )
    return progress


@router.delete(
    "/uploads/completed",
    summary="Clear Completed Rclone Uploads",
)
def clear_completed_rclone_uploads():
    cleared = rclone_service.clear_completed_uploads()
    return {"success": True, "cleared_count": cleared}


# ── Browse & Download Rclone Remote Files ─────────────────────────────────


@router.get(
    "/files",
    response_model=RcloneListResponse,
    summary="List Rclone Remote Files",
    description="List files and folders inside a configured rclone remote directory.",
)
def list_rclone_files(
    remote: str = Query(..., min_length=1, description="Configured remote name"),
    path: str = Query(default="", description="Subdirectory path inside the remote"),
    dirs_only: bool = Query(default=False, description="Return only directories"),
):
    try:
        return rclone_service.list_remote_files(remote=remote, path=path, dirs_only=dirs_only)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_412_PRECONDITION_FAILED, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Failed to list rclone remote '{remote}': {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal memuat file dari remote: {exc}",
        ) from exc


@router.post(
    "/mkdir",
    summary="Create Rclone Remote Folder",
    status_code=status.HTTP_201_CREATED,
)
def create_rclone_dir(payload: RcloneMkdirRequest):
    try:
        return rclone_service.create_remote_dir(remote=payload.remote, path=payload.path)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_412_PRECONDITION_FAILED, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Failed to create rclone folder: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal membuat folder remote: {exc}",
        ) from exc


@router.get(
    "/link",
    response_model=RcloneLinkResponse,
    summary="Get Rclone Remote File URL",
    description="Retrieve a direct/presigned URL from the rclone remote provider using `rclone link`.",
)
def get_rclone_file_link(
    remote: str = Query(..., min_length=1, description="Configured remote name"),
    path: str = Query(..., min_length=1, description="File path inside the remote"),
):
    try:
        return rclone_service.get_remote_file_link(remote=remote, path=path)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_412_PRECONDITION_FAILED, detail=str(exc)) from exc
    except Exception as exc:
        logger.error(f"Failed to get rclone link: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal mengambil URL remote: {exc}",
        ) from exc


@router.get(
    "/download",
    summary="Download File from Rclone Remote",
    description="Stream a file directly from a configured rclone remote to the client browser.",
)
def download_rclone_file(
    request: Request,
    remote: str = Query(..., min_length=1, description="Configured remote name"),
    path: str = Query(..., min_length=1, description="File path inside the remote"),
):
    try:
        meta = rclone_service.get_remote_file_meta(remote=remote, path=path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_412_PRECONDITION_FAILED, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal membaca metadata file remote: {exc}",
        ) from exc

    total_size = meta.size
    range_header = request.headers.get("Range")
    offset: Optional[int] = None
    count: Optional[int] = None
    status_code = status.HTTP_200_OK

    safe_name = meta.name.replace('"', "")
    encoded_name = quote(meta.name)
    mime_type = meta.mime_type or "application/octet-stream"
    headers = {
        "Content-Disposition": f"attachment; filename=\"{safe_name}\"; filename*=UTF-8''{encoded_name}",
        "Accept-Ranges": "bytes",
        "Access-Control-Allow-Origin": "*",
    }

    if range_header and total_size > 0:
        match = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
        if match:
            start_str, end_str = match.groups()
            start = int(start_str) if start_str else 0
            end = int(end_str) if end_str else total_size - 1
            if start >= total_size or end < start:
                raise HTTPException(
                    status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                    headers={"Content-Range": f"bytes */{total_size}"},
                )
            end = min(end, total_size - 1)
            offset = start
            count = end - start + 1
            status_code = status.HTTP_206_PARTIAL_CONTENT
            headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"
            headers["Content-Length"] = str(count)
    elif total_size > 0:
        headers["Content-Length"] = str(total_size)

    try:
        proc = rclone_service.open_download_stream(
            remote=remote,
            path=meta.path,
            offset=offset,
            count=count,
        )
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal memulai download rclone: {exc}",
        ) from exc

    def stream_generator():
        try:
            assert proc.stdout is not None
            while True:
                chunk = proc.stdout.read(256 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()

    return StreamingResponse(
        stream_generator(),
        status_code=status_code,
        headers=headers,
        media_type=mime_type,
    )
