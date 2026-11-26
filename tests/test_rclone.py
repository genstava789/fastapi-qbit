import os
import tempfile
import pytest
from unittest.mock import AsyncMock, patch, MagicMock

from app.schemas.rclone import RcloneConfigResponse, RcloneUrlRequest
from app.services.rclone_service import (
    normalize_rclone_url,
    parse_rclone_remotes,
    validate_rclone_content,
    RcloneService,
)
from bot.utils import get_rclone_config_path, cmd_exec
from bot.command.shell import run_shell


SAMPLE_RCLONE_CONF = """
[gdrive]
type = drive
client_id = fake-client-id
client_secret = fake-client-secret
scope = drive
token = {"access_token":"ya29.fake","token_type":"Bearer","refresh_token":"1//fake","expiry":"2026-11-16T12:00:00Z"}

[onedrive]
type = onedrive
token = {"access_token":"fake"}
drive_id = fake-drive-id
drive_type = personal

[hf]
type = s3
provider = Other
access_key_id = fake-key
secret_access_key = fake-secret
"""


@pytest.fixture(autouse=True)
def isolate_rclone_environment(tmp_path, monkeypatch):
    test_home = tmp_path / "fake_home"
    test_home.mkdir(parents=True, exist_ok=True)
    test_tmp = tmp_path / "tmp"
    test_tmp.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(os.path, "expanduser", lambda p: str(test_home / "rclone.conf"))
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(test_tmp))
    monkeypatch.setattr(RcloneService, "_sync_to_system_locations", lambda self, content: None)


def test_normalize_rclone_url():
    # GitHub blob to raw
    gh_blob = "https://github.com/alice/dotfiles/blob/main/rclone/rclone.conf"
    assert normalize_rclone_url(gh_blob) == "https://raw.githubusercontent.com/alice/dotfiles/main/rclone/rclone.conf"

    # GitHub Gist normal to raw
    gist_url = "https://gist.github.com/bob/1234567890abcdef"
    assert normalize_rclone_url(gist_url) == "https://gist.githubusercontent.com/bob/1234567890abcdef/raw"

    # Already raw url
    raw_url = "https://raw.githubusercontent.com/alice/dotfiles/main/rclone.conf"
    assert normalize_rclone_url(raw_url) == raw_url


def test_parse_rclone_remotes():
    remotes, details = parse_rclone_remotes(SAMPLE_RCLONE_CONF)
    assert remotes == ["gdrive", "onedrive", "hf"]
    assert len(details) == 3
    assert details[0].name == "gdrive"
    assert details[0].type == "drive"
    assert details[1].name == "onedrive"
    assert details[1].type == "onedrive"
    assert details[2].name == "hf"
    assert details[2].type == "s3"


def test_validate_rclone_content():
    # Valid content
    validate_rclone_content(SAMPLE_RCLONE_CONF)

    # Empty content raises
    with pytest.raises(ValueError, match="kosong"):
        validate_rclone_content("   \n  ")

    # HTML page raises
    with pytest.raises(ValueError, match="HTML"):
        validate_rclone_content("<!DOCTYPE html><html><body>Error 404</body></html>")

    # Random text without sections raises
    with pytest.raises(ValueError, match="Format file tidak valid"):
        validate_rclone_content("Hello this is just some random text with no keys or sections")


def test_rclone_service_save_and_status(tmp_path, monkeypatch):
    test_conf_path = str(tmp_path / "test_rclone.conf")
    service = RcloneService()
    monkeypatch.setattr(service, "get_config_path", lambda: test_conf_path)

    # Initially not configured
    status = service.get_config_status()
    assert status.configured is False
    assert status.remotes == []

    # Save content
    status = service.save_from_file_content(SAMPLE_RCLONE_CONF)
    assert status.configured is True
    assert status.remotes == ["gdrive", "onedrive", "hf"]
    assert status.file_size > 0
    assert os.path.exists(test_conf_path)

    # Re-fetch status
    status2 = service.get_config_status()
    assert status2.configured is True
    assert status2.remotes == ["gdrive", "onedrive", "hf"]

    # Delete config
    del_status = service.delete_config()
    assert del_status.configured is False
    assert not os.path.exists(test_conf_path) or os.path.getsize(test_conf_path) == 0


@pytest.mark.anyio
async def test_rclone_service_save_from_url(tmp_path, monkeypatch):
    test_conf_path = str(tmp_path / "test_rclone.conf")
    service = RcloneService()
    monkeypatch.setattr(service, "get_config_path", lambda: test_conf_path)

    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = SAMPLE_RCLONE_CONF

    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=mock_resp)):
        res = await service.save_from_url("https://gist.github.com/bob/1234567890abcdef")
        assert res.configured is True
        assert res.remotes == ["gdrive", "onedrive", "hf"]
        assert os.path.exists(test_conf_path)


def test_get_rclone_config_path(tmp_path, monkeypatch):
    conf_file = tmp_path / "rclone.conf"
    conf_file.write_text(SAMPLE_RCLONE_CONF, encoding="utf-8")

    monkeypatch.setenv("RCLONE_CONFIG", str(conf_file))
    found = get_rclone_config_path()
    assert found == str(conf_file)


@pytest.mark.anyio
async def test_bot_run_shell_rclone_injection(monkeypatch, tmp_path):
    conf_file = tmp_path / "rclone.conf"
    conf_file.write_text(SAMPLE_RCLONE_CONF, encoding="utf-8")

    monkeypatch.setattr("bot.command.shell.get_rclone_config_path", lambda: str(conf_file))
    monkeypatch.setattr("bot.command.shell.is_user_authorized", lambda uid: True)

    executed_commands = []

    async def mock_cmd_exec(cmd, shell=True, env=None):
        executed_commands.append(cmd)
        return "fake output", "", 0

    monkeypatch.setattr("bot.command.shell.cmd_exec", mock_cmd_exec)

    class MockUser:
        id = 123456

    class MockMessage:
        from_user = MockUser()
        text = "/shell rclone listremotes"
        caption = None
        async def reply_text(self, *args, **kwargs):
            pass

    msg = MockMessage()
    task = await run_shell(None, msg)
    if task:
        await task

    assert len(executed_commands) == 1
    assert f'rclone --config "{conf_file}" listremotes' == executed_commands[0]


@pytest.mark.anyio
async def test_rclone_api_endpoints(monkeypatch, tmp_path):
    from httpx import ASGITransport, AsyncClient
    from app.main import app
    from app.services.rclone_service import rclone_service

    test_conf_path = str(tmp_path / "api_rclone.conf")
    monkeypatch.setattr(rclone_service, "get_config_path", lambda: test_conf_path)
    monkeypatch.setattr(os.path, "expanduser", lambda p: str(tmp_path / "nonexistent"))

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. GET /config initially
        res = await client.get("/api/v1/rclone/config")
        assert res.status_code == 200
        data = res.json()
        assert data["configured"] is False

        # 2. POST /config/upload
        files = {"file": ("rclone.conf", SAMPLE_RCLONE_CONF.encode("utf-8"), "text/plain")}
        res = await client.post("/api/v1/rclone/config/upload", files=files)
        assert res.status_code == 200
        data = res.json()
        assert data["configured"] is True
        assert data["remotes"] == ["gdrive", "onedrive", "hf"]

        # 3. GET /config after upload
        res = await client.get("/api/v1/rclone/config")
        assert res.status_code == 200
        data = res.json()
        assert data["configured"] is True
        assert "gdrive" in data["remotes"]

        # 3b. GET & PUT /config/content
        res = await client.get("/api/v1/rclone/config/content")
        assert res.status_code == 200
        assert "[gdrive]" in res.json()["content"]

        updated_conf = SAMPLE_RCLONE_CONF + "\n[mega]\ntype = mega\n"
        res = await client.put("/api/v1/rclone/config/content", json={"content": updated_conf})
        assert res.status_code == 200
        assert "mega" in res.json()["remotes"]

        # Reject invalid raw content
        res = await client.put("/api/v1/rclone/config/content", json={"content": "plain invalid text"})
        assert res.status_code == 400

        # 4. DELETE /config
        res = await client.delete("/api/v1/rclone/config")
        assert res.status_code == 200
        data = res.json()
        assert data["configured"] is False


@pytest.mark.anyio
async def test_rclone_upload_browse_and_download_validation(monkeypatch, tmp_path):
    import json
    from httpx import ASGITransport, AsyncClient
    from app.main import app
    from app.services.rclone_service import rclone_service

    test_conf_path = str(tmp_path / "api_rclone.conf")
    monkeypatch.setattr(rclone_service, "get_config_path", lambda: test_conf_path)
    monkeypatch.setattr(os.path, "expanduser", lambda p: str(tmp_path / "nonexistent"))
    monkeypatch.setattr(rclone_service, "_ensure_rclone_binary", lambda: "/usr/bin/rclone")
    rclone_service._uploads.clear()

    sample_file = tmp_path / "movie.mkv"
    sample_file.write_bytes(b"hello-rclone-world")

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Fails safely when rclone.conf is not configured
        res = await client.post(
            "/api/v1/rclone/upload",
            json={"remote": "gdrive", "remote_path": "", "file_path": str(sample_file)},
        )
        assert res.status_code == 412

        # 2. Configure rclone.conf
        rclone_service.save_from_file_content(SAMPLE_RCLONE_CONF)

        # 3. Rejects unknown remote & traversal path
        res = await client.post(
            "/api/v1/rclone/upload",
            json={"remote": "unknown_remote", "remote_path": "", "file_path": str(sample_file)},
        )
        assert res.status_code == 400

        res = await client.post(
            "/api/v1/rclone/upload",
            json={"remote": "gdrive", "remote_path": "../escape", "file_path": str(sample_file)},
        )
        assert res.status_code == 400

        # S3 remote requires a non-empty bucket/path
        res = await client.post(
            "/api/v1/rclone/upload",
            json={"remote": "hf", "remote_path": "", "file_path": str(sample_file)},
        )
        assert res.status_code == 400
        assert "bucket" in res.json()["detail"].lower()

        # 4. Starts upload cleanly with mocked worker
        monkeypatch.setattr(rclone_service, "_resolve_local_path", lambda fp="", torrent_hash=None: str(sample_file))
        monkeypatch.setattr(rclone_service, "_upload_worker", lambda upload_id, conf_path: None)
        res = await client.post(
            "/api/v1/rclone/upload",
            json={"remote": "gdrive", "remote_path": "Movies/2026", "file_path": str(sample_file)},
        )
        assert res.status_code == 200
        upload_id = res.json()["upload_id"]

        res = await client.get(f"/api/v1/rclone/upload/{upload_id}/progress")
        assert res.status_code == 200
        assert res.json()["remote"] == "gdrive"
        assert res.json()["target_spec"] == "gdrive:Movies/2026"

        # 5. Browse remote files via lsjson mock
        lsjson_payload = [
            {"Name": "Subfolder", "Size": -1, "IsDir": True, "ModTime": "2026-11-26T10:00:00Z"},
            {"Name": "movie.mkv", "Size": 18, "IsDir": False, "ModTime": "2026-11-26T12:00:00Z", "MimeType": "video/x-matroska"},
        ]

        class FakeCompleted:
            returncode = 0
            stdout = json.dumps(lsjson_payload)
            stderr = ""

        monkeypatch.setattr("app.services.rclone_service.subprocess.run", lambda *args, **kwargs: FakeCompleted())
        res = await client.get("/api/v1/rclone/files", params={"remote": "gdrive", "path": "Movies"})
        assert res.status_code == 200
        listing = res.json()
        assert listing["remote"] == "gdrive"
        assert listing["remote_type"] == "drive"
        assert listing["items"][0]["is_directory"] is True
        assert listing["items"][1]["name"] == "movie.mkv"

        # 6. Download rclone file stream with mocked stat and Popen
        stat_payload = {
            "Name": "movie.mkv",
            "Size": 18,
            "IsDir": False,
            "ModTime": "2026-11-26T12:00:00Z",
            "MimeType": "video/x-matroska",
        }

        class FakeStatCompleted:
            returncode = 0
            stdout = json.dumps(stat_payload)
            stderr = ""

        import io

        class FakeProc:
            stdout = io.BytesIO(b"hello-rclone-world")
            stderr = io.BytesIO(b"")

            def poll(self):
                return 0

            def terminate(self):
                pass

            def wait(self, timeout=None):
                return 0

            def kill(self):
                pass

        monkeypatch.setattr("app.services.rclone_service.subprocess.run", lambda *args, **kwargs: FakeStatCompleted())
        monkeypatch.setattr("app.services.rclone_service.subprocess.Popen", lambda *args, **kwargs: FakeProc())

        res = await client.get("/api/v1/rclone/download", params={"remote": "gdrive", "path": "Movies/movie.mkv"})
        assert res.status_code == 200
        assert res.content == b"hello-rclone-world"
        assert "attachment;" in res.headers["content-disposition"]

        # 7. Get direct remote URL via rclone link
        class FakeLinkCompleted:
            returncode = 0
            stdout = "https://drive.google.com/open?id=fake123\n"
            stderr = ""

        monkeypatch.setattr("app.services.rclone_service.subprocess.run", lambda *args, **kwargs: FakeLinkCompleted())
        res = await client.get("/api/v1/rclone/link", params={"remote": "gdrive", "path": "Movies/movie.mkv"})
        assert res.status_code == 200
        assert res.json()["url"] == "https://drive.google.com/open?id=fake123"
