import io
import json
import os
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.app.plugins import PluginDispatch, PluginManager, create_router, sha256


def plugin_fixture(version, wrong_entry=False):
    plugin_id = "sample"
    files = {
        "ui/index.js": b"export function create(sdk) { return () => sdk.react.createElement('p', {}, 'Example'); }",
        "backend.py": (f"def describe(): return {{'id': '{'wrong' if wrong_entry else plugin_id}', 'host_api': 1}}\n"
                       "def invoke(operation, body): return {'operation': operation, 'echo': body}\n"
                       "def echo(account, body): return {'account': account, 'echo': body}\n"
                       "business_operations = {'echo': echo, 'preview': echo}").encode(),
    }
    release = {"id": plugin_id, "version": version, "host_api": 1,
               "export_tool": {"title": "示例", "description": "模拟插件", "offline_resource": plugin_id}}
    manifest = {**release, "frontend": "ui/index.js", "backends": {"python": "backend.py"},
                "operations": ["echo", "preview"], "offline_operations": ["preview"],
                "files": {name: sha256(value) for name, value in files.items()}}
    target = io.BytesIO()
    with ZipFile(target, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest))
        for name, body in files.items():
            archive.writestr(name, body)
    package = target.getvalue()
    return {**release, "sha256": sha256(package)}, package


def test_catalog_install_update_revoke_and_restore(tmp_path, monkeypatch):
    releases = {}
    for version, wrong in (("1.0.0", False), ("2.0.0", True), ("3.0.0", False)):
        releases[version] = plugin_fixture(version, wrong)
    corrupt, _ = plugin_fixture("4.0.0")
    releases["4.0.0"] = corrupt, b"corrupt bundle"
    payload = json.dumps([release for release, _ in releases.values()]).encode()
    manager = PluginManager(tmp_path)
    monkeypatch.setattr(manager, "download", lambda url, _limit: (
        payload if url.endswith(".json") else next(body for version, (_release, body) in releases.items() if url.endswith(f"sample-{version}.zip"))
    ))
    app = FastAPI()
    app.include_router(create_router(manager, lambda request: request.headers.get("x-local-test") == "owner",
                                     identity=lambda: "synthetic-account", offline_identity=lambda: "offline-account"))
    client = TestClient(app)
    owner = {"x-local-test": "owner"}
    asset = "/api/plugins/sample/assets/1.0.0/index.js"
    assert client.post("/api/plugins/sample/install", json={"version": "1.0.0"}).status_code == 403
    assert client.get(asset).status_code == 404
    assert client.post("/api/plugins/sample/install", json={"version": "1.0.0"}, headers=owner).status_code == 200
    assert client.get(asset).status_code == 200
    business = "/api/plugins/sample/business/"
    assert client.post(business + "echo", json={"value": 10}).json() == {"account": "synthetic-account", "echo": {"value": 10}}
    assert client.post(business + "echo", json={}, headers={"origin": "https://another-site.example"}).status_code == 403
    assert client.post(business + "refresh", json={}).status_code == 404
    assert client.post(business + "describe", json={}).status_code == 404
    assert client.post("/api/plugins/sample/run/echo", json={}).status_code == 404
    assert client.get("/api/plugins/sample/cache").status_code == 405
    offline = "/api/offline/plugins/sample/business/"
    assert client.post(offline + "echo", json={}).status_code == 404
    assert client.post(offline + "preview", json={}).json()["account"] == "offline-account"
    assert manager.cache_spec("sample").fetch(None) == {"operation": "refresh", "echo": {}}
    assert client.post("/api/plugins/sample/update", json={"version": "2.0.0"}, headers=owner).status_code == 409
    assert client.post("/api/plugins/sample/update", json={"version": "4.0.0"}, headers=owner).status_code == 409
    assert client.get(asset).status_code == 200
    assert client.post("/api/plugins/sample/disable", json={}, headers=owner).status_code == 200
    assert client.get(asset).status_code == 404
    assert client.post(business + "echo", json={}).status_code == 404
    assert manager.cache_spec("sample") is None
    assert PluginManager(tmp_path).active("sample") is None
    assert client.post("/api/plugins/sample/enable", json={}, headers=owner).status_code == 200
    assert client.post("/api/plugins/sample/update", json={"version": "3.0.0"}, headers=owner).status_code == 200
    assert client.get(asset).status_code == 404
    assert client.get("/api/plugins/sample/assets/3.0.0/index.js").status_code == 200
    assert client.post("/api/plugins/sample/uninstall", json={}, headers=owner).status_code == 200
    assert not PluginManager(tmp_path).list()
    assert client.post("/api/plugins/sample/install", json={"version": "1.0.0"}, headers=owner).status_code == 200
    with pytest.raises(ValueError):
        manager.parse_catalog(b'{"payload":"old-envelope"}')


def test_packaged_festival_backend(tmp_path, monkeypatch):
    location = os.environ.get("NEU_QA_PLUGIN_BUNDLE")
    if not location:
        pytest.skip("set NEU_QA_PLUGIN_BUNDLE to a packaged festival ZIP")
    bundle = Path(location).read_bytes()
    with ZipFile(io.BytesIO(bundle)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
    release = {field: manifest[field] for field in ("id", "version", "host_api", "export_tool")}
    release["sha256"] = sha256(bundle)
    catalog = json.dumps([release]).encode()
    manager = PluginManager(tmp_path)
    monkeypatch.setattr(manager, "download", lambda url, _limit: catalog if url.endswith(".json") else bundle)
    app = FastAPI()
    app.include_router(create_router(manager, lambda _request: True))
    app.add_middleware(PluginDispatch, manager=manager)
    client = TestClient(app)
    assert client.post("/api/plugins/festival-activities/install", json={"version": release["version"]}).status_code == 200
    assert client.get(f"/api/plugins/festival-activities/assets/{release['version']}/index.js").status_code == 200
    refresh_path = "/api/export/festival-activities/cache/refresh"
    assert client.post(refresh_path).status_code == 401
    assert client.post("/api/plugins/festival-activities/disable", json={}).status_code == 200
    assert client.post(refresh_path).json()["error_code"] == "PLUGIN_INACTIVE"
