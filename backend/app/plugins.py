from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import stat
import tempfile
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path, PurePosixPath
from threading import RLock
from urllib.parse import urlparse
from zipfile import ZipFile

import requests
from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import Response
from starlette.responses import JSONResponse
from pydantic import BaseModel, ConfigDict
from backend.core.cache.models import AccountScope, PayloadType
from backend.core.cache.registry import CacheResourceSpec

HOST_API = 1
MAX_BUNDLE = 48 << 20
RELEASE_BASE = "https://github.com/RekaYOO/NEU-JWXT-Toolkit/releases/download/"
IDENTIFIER = re.compile(r"[a-z][a-z0-9-]{0,62}")
VERSION = re.compile(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}")
DIGEST = re.compile(r"[a-f0-9]{64}")
FESTIVAL = "festival-activities"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def valid_release(release):
    return (IDENTIFIER.fullmatch(release["id"]) and release["id"] != "academic-documents"
            and VERSION.fullmatch(release["version"]) and DIGEST.fullmatch(release["sha256"])
            and type(release["host_api"]) is int and release["host_api"] >= 1
            and isinstance(release["export_tool"]["title"], str) and release["export_tool"]["title"])


def operation_set(names):
    if not isinstance(names, list) or any(not IDENTIFIER.fullmatch(name) or name in {"describe", "refresh"} for name in names):
        raise ValueError("插件业务操作无效")
    operations = set(names)
    if len(operations) != len(names):
        raise ValueError("插件业务操作重复")
    return operations


def valid_file(name):
    if not re.fullmatch(r"[A-Za-z0-9._/-]+", name):
        return False
    for element in name.split("/"):
        if not element or element.startswith(".") or element.endswith("."):
            return False
        if re.fullmatch(r"CON|AUX|PRN|NUL|COM[0-9]|LPT[0-9]", element.split(".", 1)[0].upper()):
            return False
    return True


def write_atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            handle.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


@dataclass(frozen=True)
class Package:
    manifest: dict
    root: Path
    app: object
    invoke: object
    operations: dict
    bundle: str
    enabled: bool = True

    def summary(self):
        return {**self.manifest, "enabled": self.enabled}


class PluginManager:
    def __init__(self, directory, cancel_resource=None):
        self.root = Path(directory)
        self.lock = RLock()
        self.change_lock = RLock()
        self.items = {}
        self.cancel_resource = cancel_resource
        self.restore()

    @staticmethod
    def parse_catalog(payload):
        releases = json.loads(payload)
        if not isinstance(releases, list):
            raise ValueError("官方插件目录格式无效")
        seen = set()
        for release in releases:
            key = release["id"], release["version"]
            if not valid_release(release) or key in seen:
                raise ValueError("官方插件目录内容无效")
            seen.add(key)
        return releases

    @staticmethod
    def download(address, limit):
        for _attempt in range(4):
            target = urlparse(address)
            allowed = target.netloc in {"release-assets.githubusercontent.com", "objects.githubusercontent.com"}
            allowed |= target.netloc == "github.com" and address.startswith(RELEASE_BASE)
            if target.scheme != "https" or not allowed:
                break
            with requests.get(address, timeout=(5, 15), allow_redirects=False, stream=True) as response:
                if response.is_redirect:
                    address = response.headers.get("Location", "")
                    continue
                response.raise_for_status()
                result = bytearray()
                for block in response.iter_content(64 << 10):
                    result.extend(block)
                    if len(result) > limit:
                        raise ValueError("官方插件文件超出大小限制")
                return bytes(result)
        raise ValueError("官方插件下载失败")

    def catalog(self):
        return self.parse_catalog(self.download(RELEASE_BASE + "plugins-v1/plugin-catalog-v1.json", 256 << 10))

    def prepare(self, bundle, release, enabled=True):
        if len(bundle) > MAX_BUNDLE or sha256(bundle) != release["sha256"]:
            raise ValueError("插件包摘要无效")
        with ZipFile(io.BytesIO(bundle)) as archive:
            seen, remaining = set(), 96 << 20
            entries = archive.infolist()
            if len(entries) > 40:
                raise ValueError("插件包文件过多")
            files = {}
            for entry in entries:
                name = entry.filename
                kind = stat.S_IFMT(entry.external_attr >> 16)
                if (not valid_file(name) or name.lower() in seen or kind not in {0, stat.S_IFREG}
                        or entry.file_size > remaining):
                    raise ValueError("插件包文件清单无效")
                seen.add(name.lower())
                remaining -= entry.file_size
                files[name] = archive.read(entry)
        if len(files["manifest.json"]) > 32 << 10:
            raise ValueError("插件清单超出大小限制")
        manifest = json.loads(files.pop("manifest.json"))
        if (any(manifest[field] != release[field] for field in ("id", "version", "host_api", "export_tool"))
                or manifest["host_api"] != HOST_API
                or manifest["export_tool"].get("offline_resource") not in {None, "", manifest["id"]}
                or manifest["files"] != {name: sha256(data) for name, data in files.items()}):
            raise ValueError("插件清单与官方目录不匹配")
        backend = manifest["backends"]["python"]
        operations = operation_set(manifest.get("operations", []))
        offline_operations = operation_set(manifest.get("offline_operations", []))
        if not offline_operations <= operations or (offline_operations and manifest["export_tool"].get("offline_resource") != manifest["id"]):
            raise ValueError("插件离线操作无效")
        frontend = manifest["frontend"]
        stylesheet = manifest.get("stylesheet", "")
        if (not backend.endswith(".py") or not files.get(backend) or not frontend.endswith(".js")
                or not files.get(frontend) or stylesheet and (not stylesheet.endswith(".css") or not files.get(stylesheet))):
            raise ValueError("插件缺少此平台的入口")
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        stage = Path(tempfile.mkdtemp(dir=self.root, prefix=".plugin-"))
        try:
            for name in (backend, frontend, stylesheet):
                if not name:
                    continue
                target = stage.joinpath(*PurePosixPath(name).parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(files[name])
            source = stage.joinpath(*PurePosixPath(backend).parts)
            spec = importlib.util.spec_from_file_location("neu_plugin_" + manifest["id"].replace("-", "_"), source)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            if module.describe() != {"id": manifest["id"], "host_api": HOST_API}:
                raise ValueError("插件后端自检失败")
            app = None
            if manifest["id"] == FESTIVAL and hasattr(module, "router"):
                app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
                app.include_router(module.router, prefix="/api")
            handlers = getattr(module, "business_operations", {})
            if set(handlers) != operations or not all(callable(handler) for handler in handlers.values()):
                raise ValueError("插件业务后端和清单不匹配")
            return Package(manifest, stage, app, getattr(module, "invoke", None), handlers, release["sha256"], enabled)
        except Exception:
            shutil.rmtree(stage)
            raise

    def restore(self):
        for path in self.root.glob("*.json"):
            if not IDENTIFIER.fullmatch(path.stem):
                continue
            try:
                state = json.loads(path.read_bytes())
                release = state["release"]
                if release["id"] != path.stem or not valid_release(release) or release["host_api"] != HOST_API or type(state["enabled"]) is not bool:
                    continue
                bundle = self.root / (release["sha256"] + ".zip")
                if bundle.stat().st_size <= MAX_BUNDLE:
                    self.items[path.stem] = self.prepare(bundle.read_bytes(), release, state["enabled"])
            except Exception:
                continue

    def list(self):
        with self.lock:
            return [package.summary() for package in self.items.values()]

    def active(self, identifier):
        with self.lock:
            package = self.items.get(identifier)
            return package if package and package.enabled else None

    def cache_spec(self, identifier):
        package = self.active(identifier)
        if (not package or not callable(package.invoke) or identifier == FESTIVAL
                or package.manifest["export_tool"].get("offline_resource") != identifier):
            return None

        def fetch(_context):
            if self.active(identifier) is not package:
                raise RuntimeError("插件已停用")
            return package.invoke("refresh", {})

        return CacheResourceSpec(
            resource=identifier, schema_version=1, revision_algorithm_version=1, account_scope=AccountScope.ACCOUNT,
            payload_type=PayloadType.JSON, max_age=timedelta(minutes=30), offline_readable=True,
            sensitivity="private-plugin", fetch=fetch,
        )

    def cache_keys(self, built_in):
        return tuple(item["id"] for item in self.list() if item["id"] not in built_in and self.cache_spec(item["id"]))

    def change(self, identifier, action, version):
        if not IDENTIFIER.fullmatch(identifier):
            raise ValueError("插件 ID 无效")
        with self.change_lock:
            current = self.items.get(identifier)
            destination = self.root / (identifier + ".json")
            next_package = None
            if action in {"install", "update"}:
                if (action == "update") != bool(current) or not VERSION.fullmatch(version):
                    raise ValueError("插件状态已变化，请刷新后重试")
                if current and tuple(map(int, version.split("."))) <= tuple(map(int, current.manifest["version"].split("."))):
                    raise ValueError("插件已是当前版本或更高版本")
                releases = self.catalog()
                matching = [item for item in releases if item["id"] == identifier and item["version"] == version and item["host_api"] == HOST_API]
                if not matching:
                    raise ValueError("没有兼容的官方插件版本")
                release = matching[0]
                bundle = self.download(f"{RELEASE_BASE}plugin-{identifier}-v{version}/{identifier}-{version}.zip", MAX_BUNDLE)
                enabled = current is None or current.enabled
                next_package = self.prepare(bundle, release, enabled)
                state = {"release": release, "enabled": enabled}
                try:
                    write_atomic(self.root / (release["sha256"] + ".zip"), bundle)
                    write_atomic(destination, json.dumps(state).encode())
                except Exception:
                    shutil.rmtree(next_package.root)
                    raise
            elif current and action in {"enable", "disable"}:
                enabled = action == "enable"
                state = json.loads(destination.read_bytes())
                state.pop("catalog", None)
                state["enabled"] = enabled
                write_atomic(destination, json.dumps(state).encode())
                next_package = Package(current.manifest, current.root, current.app, current.invoke, current.operations, current.bundle, enabled)
            elif current and action == "uninstall":
                destination.unlink()
            else:
                raise ValueError("插件操作与当前状态不匹配")
            with self.lock:
                if next_package:
                    self.items[identifier] = next_package
                else:
                    del self.items[identifier]
            if current and current.enabled and self.cancel_resource:
                resource = current.manifest.get("export_tool", {}).get("offline_resource")
                if resource:
                    self.cancel_resource(resource)
            if current and (not next_package or next_package.root != current.root):
                shutil.rmtree(current.root, ignore_errors=True)
            if current and (not next_package or next_package.bundle != current.bundle):
                (self.root / (current.bundle + ".zip")).unlink(missing_ok=True)


class PluginChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: str = ""


class PluginDispatch:
    def __init__(self, app, manager):
        self.app = app
        self.manager = manager

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope["path"]
        parts = path.split("/")
        exported = len(parts) >= 4 and parts[1:3] == ["api", "export"]
        identifier = parts[3] if exported else FESTIVAL
        active = self.manager.active(identifier)
        if exported and active and active.app:
            rejected = False

            async def current_send(message):
                nonlocal rejected
                if message["type"] == "http.response.start" and self.manager.active(identifier) is not active:
                    rejected = True
                    unavailable = JSONResponse({"detail": "插件状态已变化", "error_code": "PLUGIN_INACTIVE"}, status_code=409)
                    await unavailable(scope, receive, send)
                if not rejected:
                    await send(message)

            await active.app(scope, receive, current_send)
            return
        festival_paths = {
            f"/api/offline/{FESTIVAL}", f"/api/cache/refresh/{FESTIVAL}",
        }
        if not active and identifier == FESTIVAL and (exported or path in festival_paths):
            response = JSONResponse({"detail": "请先安装并启用插件", "error_code": "PLUGIN_INACTIVE"}, status_code=404)
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)


def create_router(manager, can_manage, identity=None, offline_identity=None, identity_epoch=lambda: None):
    router = APIRouter()

    def business_origin_allowed(request):
        origin = request.headers.get("origin")
        return (request.headers.get("sec-fetch-site") != "cross-site"
                and (not origin or origin in {f"http://{request.headers.get('host')}", f"https://{request.headers.get('host')}"}))

    @router.get("/api/plugins")
    def status(request: Request, response: Response):
        response.headers["Cache-Control"] = "no-store"
        return {"plugins": manager.list(), "can_manage": can_manage(request), "host_api": HOST_API}

    @router.get("/api/plugins/catalog")
    def catalog(request: Request, response: Response):
        if not can_manage(request):
            raise HTTPException(403, "请联系站点管理员管理插件")
        response.headers["Cache-Control"] = "no-store"
        try:
            releases = manager.catalog()
        except Exception as error:
            raise HTTPException(503, "无法校验或读取官方插件目录") from error
        return {"releases": releases}

    @router.post("/api/plugins/{identifier}/{action}")
    def change(identifier: str, action: str, body: PluginChange, request: Request, response: Response):
        if not can_manage(request):
            raise HTTPException(403, "请联系站点管理员管理插件")
        response.headers["Cache-Control"] = "no-store"
        try:
            manager.change(identifier, action, body.version)
        except Exception as error:
            raise HTTPException(409, "插件操作失败，请检查官方目录与当前安装状态后重试") from error
        return status(request, response)

    @router.get("/api/plugins/{identifier}/assets/{version}/{asset}")
    def asset(identifier: str, version: str, asset: str):
        package = manager.active(identifier)
        field, content_type = {
            "index.js": ("frontend", "text/javascript"), "index.css": ("stylesheet", "text/css"),
        }.get(asset, ("", ""))
        name = package.manifest.get(field) if package and package.manifest["version"] == version else None
        if not name:
            raise HTTPException(404, "插件资源不可用")
        return Response(package.root.joinpath(*PurePosixPath(name).parts).read_bytes(), media_type=content_type,
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    def business(identifier, operation, body, request, response, get_identity, offline=False):
        if not business_origin_allowed(request):
            raise HTTPException(403, "插件业务请求必须来自本站")
        package = manager.active(identifier)
        handler = package.operations.get(operation) if package else None
        if not handler or (offline and operation not in package.manifest.get("offline_operations", [])):
            raise HTTPException(404, "插件操作不可用")
        account = get_identity() if get_identity else None
        if not account:
            raise HTTPException(401, "请先登录")
        epoch = identity_epoch()
        response.headers["Cache-Control"] = "no-store"
        result = handler(account, body)
        if manager.active(identifier) is not package or get_identity() != account or identity_epoch() != epoch:
            raise HTTPException(409, "插件或登录账号状态已变化")
        return result

    @router.post("/api/plugins/{identifier}/business/{operation}")
    def online_business(identifier: str, operation: str, body: dict, request: Request, response: Response):
        return business(identifier, operation, body, request, response, identity)

    @router.post("/api/offline/plugins/{identifier}/business/{operation}")
    def offline_business(identifier: str, operation: str, body: dict, request: Request, response: Response):
        return business(identifier, operation, body, request, response, offline_identity, offline=True)

    return router
