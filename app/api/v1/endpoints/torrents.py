import re
from typing import List, Optional
from fastapi import APIRouter, File, Form, HTTPException, Query, Response, UploadFile, status
from app.schemas.torrent import (
    AddMagnetRequest,
    ForceStartRequest,
    TorrentActionResponse,
    TorrentItemResponse,
    BulkDeleteTorrentsRequest,
    BulkActionRequest,
)
from app.services.qbit_service import is_add_torrent_success, qbit_service

router = APIRouter()


def _parse_hashes(torrent_hash: str) -> List[str]:
    hashes = [h.strip() for h in re.split(r"[,|]", torrent_hash) if h.strip()]
    if not hashes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No torrent hash provided.",
        )
    return hashes


def _require_bulk_hashes(raw_hashes: List[str], detail: str = "No torrent hashes provided.") -> List[str]:
    hashes = [h.strip() for h in raw_hashes if h.strip()]
    if not hashes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=detail,
        )
    return hashes


@router.post(
    "/add-magnet",
    response_model=TorrentActionResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Add Magnet Link",
    description="Add a new torrent download via magnet URI link.",
)
def add_magnet(payload: AddMagnetRequest):
    try:
        result = qbit_service.add_magnet(
            magnet_url=payload.magnet_url,
            save_path=payload.save_path,
            category=payload.category,
            is_paused=payload.is_paused,
            tags=payload.tags,
            skip_checking=payload.skip_checking,
            auto_tmm=payload.auto_tmm,
        )
        if is_add_torrent_success(result):
            return TorrentActionResponse(
                success=True,
                message="Magnet link successfully queued for download.",
                data={"result": str(result), "category": payload.category},
            )
        else:
            return TorrentActionResponse(
                success=False,
                message=f"Could not add magnet link (it may already exist in your download queue: '{result}').",
                data={"result": str(result)},
            )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to add magnet link: {str(e)}",
        )


@router.post(
    "/add-file",
    response_model=TorrentActionResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload .torrent File",
    description="Add a new torrent download by uploading a .torrent file directly.",
)
async def add_torrent_file(
    file: UploadFile = File(..., description="The .torrent file to upload"),
    save_path: Optional[str] = Form(default=None, description="Custom save path on server"),
    category: Optional[str] = Form(default=None, description="Category name"),
    is_paused: bool = Form(default=False, description="Add torrent in paused state"),
    tags: Optional[str] = Form(default=None, description="Optional comma-separated tags"),
    skip_checking: bool = Form(default=False, description="Skip hash checking for existing local files"),
    auto_tmm: Optional[bool] = Form(default=None, description="Automatic Torrent Management"),
):
    if not file.filename or not file.filename.lower().endswith(".torrent"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file must have a .torrent extension.",
        )
    parsed_tags = [t.strip() for t in tags.split(",") if t.strip()] if tags else None
    try:
        content = await file.read()
        result = qbit_service.add_torrent_file(
            torrent_file_bytes=content,
            save_path=save_path,
            category=category,
            is_paused=is_paused,
            tags=parsed_tags,
            skip_checking=skip_checking,
            auto_tmm=auto_tmm,
        )
        if is_add_torrent_success(result):
            return TorrentActionResponse(
                success=True,
                message=f"Torrent file '{file.filename}' successfully queued.",
                data={"result": str(result), "filename": file.filename},
            )
        else:
            return TorrentActionResponse(
                success=False,
                message=f"Could not add torrent file (it may already exist or was rejected by qBittorrent: '{result}').",
                data={"result": str(result)},
            )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to add torrent file: {str(e)}",
        )


@router.get(
    "",
    response_model=List[TorrentItemResponse],
    summary="List Torrents",
    description="Get list of torrents currently managed by qBittorrent.",
)
def list_torrents(
    status_filter: Optional[str] = Query(
        default=None,
        description="Filter by state (e.g., downloading, completed, paused, active, inactive)",
    ),
    category: Optional[str] = Query(default=None, description="Filter by category"),
    tag: Optional[str] = Query(default=None, description="Filter by tag"),
):
    try:
        return qbit_service.list_torrents(
            status_filter=status_filter,
            category=category,
            tag=tag,
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to fetch torrents: {str(e)}",
        )


@router.get(
    "/{torrent_hash}",
    response_model=TorrentItemResponse,
    summary="Get Torrent Details",
    description="Retrieve details and progress for a single torrent by its hash.",
)
def get_torrent(torrent_hash: str):
    try:
        torrent = qbit_service.get_torrent(torrent_hash)
        if not torrent:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Torrent with hash '{torrent_hash}' not found.",
            )
        return torrent
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to retrieve torrent: {str(e)}",
        )


@router.post(
    "/bulk-pause",
    response_model=TorrentActionResponse,
    summary="Bulk Pause Torrents",
    description="Pause multiple active torrents in a single request.",
)
def bulk_pause_torrents(payload: BulkActionRequest):
    hashes = _require_bulk_hashes(payload.hashes)
    try:
        qbit_service.pause_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) paused successfully.",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to pause torrents: {str(e)}",
        )


@router.post(
    "/bulk-resume",
    response_model=TorrentActionResponse,
    summary="Bulk Resume Torrents",
    description="Resume multiple paused torrents in a single request.",
)
def bulk_resume_torrents(payload: BulkActionRequest):
    hashes = _require_bulk_hashes(payload.hashes)
    try:
        qbit_service.resume_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) resumed successfully.",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to resume torrents: {str(e)}",
        )


@router.post(
    "/bulk-reannounce",
    response_model=TorrentActionResponse,
    summary="Bulk Reannounce Torrents",
    description="Force immediate tracker re-announce for multiple torrents.",
)
def bulk_reannounce_torrents(payload: BulkActionRequest):
    hashes = _require_bulk_hashes(payload.hashes)
    try:
        qbit_service.reannounce_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) re-announced to tracker(s).",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to re-announce torrents: {str(e)}",
        )


@router.post(
    "/bulk-delete",
    response_model=TorrentActionResponse,
    summary="Bulk Delete Torrents",
    description="Remove multiple torrents from qBittorrent in a single atomic request.",
)
def bulk_delete_torrents(payload: BulkDeleteTorrentsRequest):
    hashes = _require_bulk_hashes(payload.hashes, "No torrent hashes provided for deletion.")
    try:
        qbit_service.delete_torrent(hashes, delete_files=payload.delete_files)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) deleted successfully (delete_files={payload.delete_files}).",
            data={"hashes": hashes, "delete_files": payload.delete_files},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to delete torrents: {str(e)}",
        )


@router.post(
    "/{torrent_hash}/pause",
    response_model=TorrentActionResponse,
    summary="Pause Torrent",
    description="Pause an active torrent download (accepts single or pipe/comma separated hashes).",
)
def pause_torrent(torrent_hash: str):
    hashes = _parse_hashes(torrent_hash)
    try:
        qbit_service.pause_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) paused successfully.",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to pause torrent: {str(e)}",
        )


@router.post(
    "/{torrent_hash}/resume",
    response_model=TorrentActionResponse,
    summary="Resume Torrent",
    description="Resume a paused torrent (accepts single or pipe/comma separated hashes).",
)
def resume_torrent(torrent_hash: str):
    hashes = _parse_hashes(torrent_hash)
    try:
        qbit_service.resume_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) resumed successfully.",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to resume torrent: {str(e)}",
        )


@router.post(
    "/{torrent_hash}/reannounce",
    response_model=TorrentActionResponse,
    summary="Force Reannounce Torrent",
    description="Force immediate tracker re-announce for one or more torrents.",
)
def reannounce_torrent(torrent_hash: str):
    hashes = _parse_hashes(torrent_hash)
    try:
        qbit_service.reannounce_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) re-announced to tracker(s).",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to re-announce torrent: {str(e)}",
        )


@router.post(
    "/{torrent_hash}/recheck",
    response_model=TorrentActionResponse,
    summary="Force Recheck Torrent",
    description="Trigger local file hash verification for one or more torrents.",
)
def recheck_torrent(torrent_hash: str):
    hashes = _parse_hashes(torrent_hash)
    try:
        qbit_service.recheck_torrent(hashes)
        return TorrentActionResponse(
            success=True,
            message=f"Hash recheck started for {len(hashes)} torrent(s).",
            data={"hashes": hashes},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to recheck torrent: {str(e)}",
        )


@router.post(
    "/{torrent_hash}/force-start",
    response_model=TorrentActionResponse,
    summary="Toggle Force Start",
    description="Enable or disable Force Start to bypass queue limits (useful for private tracker seeding).",
)
def force_start_torrent(torrent_hash: str, payload: ForceStartRequest):
    hashes = _parse_hashes(torrent_hash)
    try:
        qbit_service.set_force_start(hashes, enable=payload.enable)
        action_label = "enabled" if payload.enable else "disabled"
        return TorrentActionResponse(
            success=True,
            message=f"Force Start {action_label} for {len(hashes)} torrent(s).",
            data={"hashes": hashes, "enable": payload.enable},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to set force start: {str(e)}",
        )


@router.delete(
    "/{torrent_hash}",
    response_model=TorrentActionResponse,
    summary="Delete Torrent",
    description="Remove a torrent (or multiple separated by comma/pipe) from qBittorrent, optionally deleting downloaded data files.",
)
def delete_torrent(
    torrent_hash: str,
    delete_files: bool = Query(
        default=False,
        description="If true, permanently delete downloaded files on disk.",
    ),
):
    hashes = _parse_hashes(torrent_hash)
    try:
        qbit_service.delete_torrent(hashes, delete_files=delete_files)
        return TorrentActionResponse(
            success=True,
            message=f"{len(hashes)} torrent(s) deleted successfully (delete_files={delete_files}).",
            data={"hashes": hashes, "delete_files": delete_files},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to delete torrent: {str(e)}",
        )


@router.get(
    "/{torrent_hash}/export",
    summary="Download .torrent File",
    description="Export and download the .torrent metainfo file for a torrent.",
)
def export_torrent(torrent_hash: str):
    try:
        content = qbit_service.export_torrent_file(torrent_hash)
        torrent = qbit_service.get_torrent(torrent_hash)
        filename = f"{torrent['name']}.torrent" if torrent else f"{torrent_hash}.torrent"
        return Response(
            content=content,
            media_type="application/x-bittorrent",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to export torrent: {str(e)}",
        )

