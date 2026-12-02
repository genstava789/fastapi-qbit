import pytest
from httpx import ASGITransport, AsyncClient
from app.main import app


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_root_dashboard():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/")
        assert response.status_code == 200
        assert "fastapi-qbit" in response.text
        assert "qBittorrent Web UI" in response.text


@pytest.mark.anyio
async def test_health_endpoint(monkeypatch):
    from app.services.qbit_service import qbit_service

    monkeypatch.setattr(qbit_service, "check_connection", lambda: (True, "v5.3.0"))
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/api/v1/health")
        assert response.status_code == 200
        data = response.json()
        assert "status" in data
        assert "app_version" in data
        assert "qbittorrent_connected" in data


@pytest.mark.anyio
async def test_list_torrents(monkeypatch):
    from app.services.qbit_service import qbit_service

    monkeypatch.setattr(qbit_service, "list_torrents", lambda **kwargs: [])
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/api/v1/torrents")
        assert response.status_code == 200
        data = response.json()
        assert isinstance(data, list)


def test_qbit_service_extract_peers_and_seeds(monkeypatch):
    from app.services.qbit_service import qbit_service

    class MockTorrent:
        def __init__(self, data):
            for k, v in data.items():
                setattr(self, k, v)

    raw_data = {
        "hash": "abc123hash",
        "name": "Ubuntu Linux",
        "state": "downloading",
        "progress": 0.45,
        "total_size": 1000000,
        "downloaded": 450000,
        "uploaded": 5000,
        "dlspeed": 1024000,
        "upspeed": 51200,
        "eta": 120,
        "save_path": "/downloads",
        "content_path": "/downloads/Ubuntu Linux",
        "ratio": 0.11,
        "num_seeds": 8,
        "num_complete": 45,
        "num_leechs": 3,
        "num_incomplete": 12,
        "added_on": 1700000000,
    }

    mock_client = type("MockClient", (), {
        "torrents_info": lambda self, **kwargs: [MockTorrent(raw_data)],
    })()
    monkeypatch.setattr(qbit_service, "get_client", lambda: mock_client)

    torrents = qbit_service.list_torrents()
    assert len(torrents) == 1
    t = torrents[0]
    assert t["num_seeds"] == 8
    assert t["num_complete"] == 45
    assert t["num_leechs"] == 3
    assert t["num_incomplete"] == 12
    assert t["added_on"] == 1700000000
    assert t["download_speed"] == 1024000
    assert t["upload_speed"] == 51200

    # Also test when raw items are dictionaries
    mock_dict_client = type("MockClient", (), {
        "torrents_info": lambda self, **kwargs: [dict(raw_data)],
    })()
    monkeypatch.setattr(qbit_service, "get_client", lambda: mock_dict_client)

    dict_torrents = qbit_service.list_torrents()
    assert len(dict_torrents) == 1
    dt = dict_torrents[0]
    assert dt["num_seeds"] == 8
    assert dt["num_complete"] == 45
    assert dt["num_leechs"] == 3
    assert dt["num_incomplete"] == 12
    assert dt["added_on"] == 1700000000


@pytest.mark.anyio
async def test_add_magnet_validation_error():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/api/v1/torrents/add-magnet",
            json={"magnet_url": "https://example.com/not-a-magnet"},
        )
        assert response.status_code == 422


@pytest.mark.anyio
async def test_add_file_validation_error():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        files = {"file": ("test.txt", b"plain text content", "text/plain")}
        response = await client.post("/api/v1/torrents/add-file", files=files)
        assert response.status_code == 400
        assert "must have a .torrent extension" in response.json()["detail"]


@pytest.mark.anyio
async def test_webtorrent_redirect():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/webtorrent", follow_redirects=False)
        assert response.status_code == 307
        assert response.headers["location"] == "/webtorrent/"


@pytest.mark.anyio
async def test_system_stats_endpoint():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/api/v1/system/stats")
        assert response.status_code == 200
        data = response.json()
        assert "hostname" in data
        assert "os_name" in data
        assert "cpu_cores" in data and data["cpu_cores"] >= 1
        assert "ram_total_bytes" in data and data["ram_total_bytes"] > 0
        assert "disk_total_bytes" in data and data["disk_total_bytes"] > 0
        assert "uptime_seconds" in data
        assert "default_save_path" in data


@pytest.mark.anyio
async def test_system_paths_traversal_protection(tmp_path, monkeypatch):
    from app.core.config import settings

    sub = tmp_path / "complete"
    sub.mkdir()
    sample_file = tmp_path / "test_file.txt"
    sample_file.write_text("hello world")
    monkeypatch.setattr(settings, "DEFAULT_SAVE_PATH", str(tmp_path))

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # Allowed root browse
        ok_resp = await client.get("/api/v1/system/paths")
        assert ok_resp.status_code == 200
        ok_data = ok_resp.json()
        assert any(d["name"] == "complete" for d in ok_data["directories"])
        assert any(f["name"] == "test_file.txt" for f in ok_data.get("files", []))

        # Traversal attempt outside DEFAULT_SAVE_PATH must be rejected
        bad_resp = await client.get("/api/v1/system/paths", params={"path": str(tmp_path.parent)})
        assert bad_resp.status_code == 403


@pytest.mark.anyio
async def test_system_local_files_listing_and_deletion(tmp_path, monkeypatch):
    from app.core.config import settings
    from app.services.qbit_service import qbit_service

    monkeypatch.setattr(settings, "DEFAULT_SAVE_PATH", str(tmp_path))
    monkeypatch.setattr(qbit_service, "check_connection", lambda: (False, None))

    # Create directory and file
    sub_dir = tmp_path / "Downloads"
    sub_dir.mkdir()
    file_a = sub_dir / "copied_from_drive.mkv"
    file_a.write_bytes(b"dummy video content")

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # List files
        list_resp = await client.get("/api/v1/system/files")
        assert list_resp.status_code == 200
        list_data = list_resp.json()
        assert "files" in list_data
        file_names = [f["name"] for f in list_data["files"]]
        assert "Downloads" in file_names
        assert "copied_from_drive.mkv" in file_names

        # Rename file
        rename_resp = await client.patch(
            "/api/v1/system/files",
            json={"path": str(file_a), "new_name": "renamed_drive_file.mkv"},
        )
        assert rename_resp.status_code == 200
        assert rename_resp.json()["success"] is True
        renamed_path = sub_dir / "renamed_drive_file.mkv"
        assert renamed_path.exists()
        assert not file_a.exists()

        # Delete file
        del_resp = await client.delete(
            "/api/v1/system/files",
            params={"path": str(renamed_path)},
        )
        assert del_resp.status_code == 200
        assert del_resp.json()["success"] is True
        assert not renamed_path.exists()


@pytest.mark.anyio
async def test_add_magnet_reseed_params(monkeypatch):
    from app.services.qbit_service import qbit_service

    captured = {}

    def fake_add_magnet(**kwargs):
        captured.update(kwargs)
        return "Ok."

    monkeypatch.setattr(qbit_service, "add_magnet", fake_add_magnet)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/api/v1/torrents/add-magnet",
            json={
                "magnet_url": "magnet:?xt=urn:btih:3b245504cf5f11bbdbe1201cea6a6bf45a004e6d",
                "save_path": "/downloads/complete",
                "skip_checking": True,
                "auto_tmm": False,
            },
        )
        assert response.status_code == 201
        assert response.json()["success"] is True
        assert captured["save_path"] == "/downloads/complete"
        assert captured["skip_checking"] is True
        assert captured["auto_tmm"] is False


@pytest.mark.anyio
async def test_add_file_reseed_params(monkeypatch):
    from app.services.qbit_service import qbit_service

    captured = {}

    def fake_add_torrent_file(**kwargs):
        captured.update(kwargs)
        return "Ok."

    monkeypatch.setattr(qbit_service, "add_torrent_file", fake_add_torrent_file)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/api/v1/torrents/add-file",
            files={"file": ("ubuntu.torrent", b"d8:announce1:xe", "application/x-bittorrent")},
            data={
                "save_path": "/downloads/complete",
                "skip_checking": "true",
                "auto_tmm": "false",
            },
        )
        assert response.status_code == 201
        assert response.json()["success"] is True
        assert captured["save_path"] == "/downloads/complete"
        assert captured["skip_checking"] is True
        assert captured["auto_tmm"] is False


@pytest.mark.anyio
async def test_add_magnet_torrents_added_metadata_success(monkeypatch):
    import qbittorrentapi
    from app.services.qbit_service import qbit_service

    meta = qbittorrentapi.torrents.TorrentsAddedMetadata(
        {
            "added_torrent_ids": ["094a7f561ec0c6bafd4bee07842b610e3d475386"],
            "failure_count": 0,
            "pending_count": 0,
            "success_count": 1,
        }
    )
    monkeypatch.setattr(qbit_service, "add_magnet", lambda **kwargs: meta)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/api/v1/torrents/add-magnet",
            json={
                "magnet_url": "magnet:?xt=urn:btih:094a7f561ec0c6bafd4bee07842b610e3d475386",
            },
        )
        assert response.status_code == 201
        data = response.json()
        assert data["success"] is True
        assert data["message"] == "Magnet link successfully queued for download."


@pytest.mark.anyio
async def test_add_magnet_torrents_added_metadata_failure(monkeypatch):
    import qbittorrentapi
    from app.services.qbit_service import qbit_service

    meta = qbittorrentapi.torrents.TorrentsAddedMetadata(
        {
            "added_torrent_ids": [],
            "failure_count": 1,
            "pending_count": 0,
            "success_count": 0,
        }
    )
    monkeypatch.setattr(qbit_service, "add_magnet", lambda **kwargs: meta)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/api/v1/torrents/add-magnet",
            json={
                "magnet_url": "magnet:?xt=urn:btih:094a7f561ec0c6bafd4bee07842b610e3d475386",
            },
        )
        assert response.status_code == 201
        data = response.json()
        assert data["success"] is False
        assert "Could not add magnet link" in data["message"]


@pytest.mark.anyio
async def test_bulk_delete_torrents(monkeypatch):
    from app.services.qbit_service import qbit_service

    deleted_hashes = []
    deleted_files_flag = []

    def mock_delete(torrent_hash, delete_files=False):
        deleted_hashes.append(torrent_hash)
        deleted_files_flag.append(delete_files)

    monkeypatch.setattr(qbit_service, "delete_torrent", mock_delete)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Test POST /api/v1/torrents/bulk-delete
        resp1 = await client.post(
            "/api/v1/torrents/bulk-delete",
            json={"hashes": ["hash1", "hash2"], "delete_files": True},
        )
        assert resp1.status_code == 200
        data1 = resp1.json()
        assert data1["success"] is True
        assert "2 torrent(s) deleted" in data1["message"]
        assert deleted_hashes[-1] == ["hash1", "hash2"]
        assert deleted_files_flag[-1] is True

        # 2. Test DELETE /api/v1/torrents/{hash1,hash2} comma-separated
        resp2 = await client.delete(
            "/api/v1/torrents/hashA,hashB?delete_files=true"
        )
        assert resp2.status_code == 200
        data2 = resp2.json()
        assert data2["success"] is True
        assert deleted_hashes[-1] == ["hashA", "hashB"]


@pytest.mark.anyio
async def test_bulk_pause_and_resume_torrents(monkeypatch):
    from app.services.qbit_service import qbit_service

    paused = []
    resumed = []

    monkeypatch.setattr(qbit_service, "pause_torrent", lambda h: paused.append(h))
    monkeypatch.setattr(qbit_service, "resume_torrent", lambda h: resumed.append(h))

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # Bulk pause
        resp1 = await client.post(
            "/api/v1/torrents/bulk-pause",
            json={"hashes": ["h1", "h2"]},
        )
        assert resp1.status_code == 200
        assert paused[-1] == ["h1", "h2"]

        # Bulk resume
        resp2 = await client.post(
            "/api/v1/torrents/bulk-resume",
            json={"hashes": ["h1", "h2"]},
        )
        assert resp2.status_code == 200
        assert resumed[-1] == ["h1", "h2"]


def test_sanitize_tracker_url_and_private_error_diagnostics(monkeypatch):
    from app.services.qbit_service import qbit_service, sanitize_tracker_url, validate_torrent_bytes

    assert (
        sanitize_tracker_url("https://tracker.torrentleech.org/a/adc7ae95c16c00fb91a8bc278a5b0f71/announce")
        == "https://tracker.torrentleech.org/a/***/announce"
    )
    assert (
        sanitize_tracker_url("https://private.example/announce.php?passkey=0123456789abcdef0123456789abcdef&id=5")
        == "https://private.example/announce.php?passkey=%2A%2A%2A&id=5"
    )
    assert sanitize_tracker_url("** [DHT] **") == "** [DHT] **"

    with pytest.raises(ValueError, match="HTML"):
        validate_torrent_bytes(b"<!DOCTYPE html><html><body>Login</body></html>")

    raw_torrent = {
        "hash": "3d3065075373948069d0a024f7c8ddd14597cc35",
        "name": "Family.Guy.S02.1080p",
        "state": "error",
        "progress": 0.0,
        "total_size": 10000,
        "downloaded": 0,
        "uploaded": 0,
        "dlspeed": 0,
        "upspeed": 0,
        "eta": 8640000,
        "save_path": "/downloads",
        "private": True,
        "tracker": "https://tracker.torrentleech.org/a/adc7ae95c16c00fb91a8bc278a5b0f71/announce",
        "force_start": False,
        "reannounce_in": 60,
    }

    class MockLog:
        def main(self, last_known_id=-1):
            return [
                {
                    "id": 261,
                    "type": 4,
                    "message": 'File error alert. Torrent: "Family.Guy.S02.1080p". File: "/downloads/f.mkv". Reason: "3d3065 file_open (/downloads/f.mkv) error: Read-only file system"',
                }
            ]

    mock_client = type("MockClient", (), {
        "torrents_info": lambda self, **kwargs: [dict(raw_torrent)],
        "torrents_trackers": lambda self, torrent_hash: [
            {"url": "** [DHT] **", "status": 0, "msg": "This torrent is private", "num_peers": 0, "num_seeds": 0, "num_leeches": 0, "tier": 0},
            {"url": "https://tracker.torrentleech.org/a/adc7ae95c16c00fb91a8bc278a5b0f71/announce", "status": 2, "msg": "", "num_peers": 50, "num_seeds": 200, "num_leeches": 1, "tier": 0},
        ],
        "log": MockLog(),
    })()
    monkeypatch.setattr(qbit_service, "get_client", lambda: mock_client)

    items = qbit_service.list_torrents()
    assert len(items) == 1
    assert items[0]["is_private"] is True
    assert items[0]["tracker_host"] == "tracker.torrentleech.org"
    assert "Read-only file system" in items[0]["error_message"]

    detail = qbit_service.get_torrent("3d3065075373948069d0a024f7c8ddd14597cc35")
    assert detail is not None
    assert len(detail["trackers"]) == 1
    assert detail["trackers"][0]["url"] == "https://tracker.torrentleech.org/a/***/announce"
    assert detail["trackers"][0]["status_label"] == "Working"


@pytest.mark.anyio
async def test_private_tracker_actions_and_invalid_torrent_upload(monkeypatch):
    from app.services.qbit_service import qbit_service

    reannounced = []
    rechecked = []
    forced = []

    monkeypatch.setattr(qbit_service, "reannounce_torrent", lambda h: reannounced.append(h))
    monkeypatch.setattr(qbit_service, "recheck_torrent", lambda h: rechecked.append(h))
    monkeypatch.setattr(qbit_service, "set_force_start", lambda h, enable=True: forced.append((h, enable)))

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r1 = await client.post("/api/v1/torrents/abc123/reannounce")
        assert r1.status_code == 200
        assert reannounced[-1] == ["abc123"]

        r2 = await client.post("/api/v1/torrents/abc123/recheck")
        assert r2.status_code == 200
        assert rechecked[-1] == ["abc123"]

        r3 = await client.post("/api/v1/torrents/abc123/force-start", json={"enable": True})
        assert r3.status_code == 200
        assert forced[-1] == (["abc123"], True)

        r4 = await client.post("/api/v1/torrents/bulk-reannounce", json={"hashes": ["h1", "h2"]})
        assert r4.status_code == 200
        assert reannounced[-1] == ["h1", "h2"]

        # HTML payload disguised as .torrent must return clear 400
        r5 = await client.post(
            "/api/v1/torrents/add-file",
            files={"file": ("private.TORRENT", b"<html><body>Please login</body></html>", "application/x-bittorrent")},
        )
        assert r5.status_code == 400
        assert "HTML" in r5.json()["detail"]


@pytest.mark.anyio
async def test_qbit_network_status_and_update(monkeypatch):
    from app.services.qbit_service import qbit_service

    state = {
        "connection_status": "connected",
        "dht_nodes": 320,
        "last_external_address_v4": "185.209.179.229",
        "listen_port": 51007,
        "announce_port": 40526,
        "announce_ip": "206.223.233.65",
        "random_port": False,
        "upnp": False,
        "max_connec": 1000,
        "max_connec_per_torrent": 200,
        "max_uploads": 40,
        "max_uploads_per_torrent": 10,
        "connection_speed": 50,
    }

    monkeypatch.setattr(qbit_service, "get_network_status", lambda: dict(state))

    def fake_update(updates):
        state.update(updates)
        return dict(state)

    monkeypatch.setattr(qbit_service, "update_network_settings", fake_update)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r_get = await client.get("/api/v1/system/qbit-network")
        assert r_get.status_code == 200
        assert r_get.json()["announce_port"] == 40526
        assert r_get.json()["connection_status"] == "connected"

        r_put = await client.put(
            "/api/v1/system/qbit-network",
            json={"max_connec": 1500, "announce_port": 40526},
        )
        assert r_put.status_code == 200
        assert r_put.json()["max_connec"] == 1500



