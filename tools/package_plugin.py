import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]


def serialized(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def run(version, output, previous, source, ui_directory, worker):
    releases = []
    if previous and previous.is_file():
        releases = json.loads(previous.read_bytes())
        if isinstance(releases, dict) and "payload" in releases:
            releases = json.loads(base64.b64decode(releases["payload"], validate=True))
        if not isinstance(releases, list):
            raise ValueError("Invalid previous plugin catalog")
    with TemporaryDirectory() as temporary:
        stage = Path(temporary)
        ui = ui_directory or stage / "ui"
        if ui_directory is None:
            subprocess.run(["node", "build-plugin.mjs", str(ui)], cwd=ROOT / "frontend", check=True)
        manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", manifest["id"]):
            raise ValueError("Invalid plugin identifier")
        manifest["version"] = version
        files = {manifest["frontend"]: ui / "index.js"}
        if manifest.get("stylesheet"):
            files[manifest["stylesheet"]] = ui / "index.css"
        for system, name in manifest["backends"].items():
            if system == "python":
                files[name] = source / "backend.py"
                continue
            operating_system, architecture = system.split("-", 1)
            destination = stage / name
            destination.parent.mkdir(exist_ok=True, parents=True)
            subprocess.run(["go", "build", "-trimpath", "-ldflags=-s -w", "-o", str(destination), worker],
                           cwd=ROOT, check=True, env={**os.environ, "GOOS": operating_system, "GOARCH": architecture, "CGO_ENABLED": "0"})
            files[name] = destination
        manifest["files"] = {name: hashlib.sha256(source.read_bytes()).hexdigest() for name, source in files.items()}
        output.mkdir(exist_ok=True, parents=True)
        bundle = output / f"{manifest['id']}-{version}.zip"
        with ZipFile(bundle, "w") as archive:
            for name, source in sorted(files.items()):
                archive.writestr(ZipInfo(name), source.read_bytes(), compress_type=ZIP_DEFLATED)
            archive.writestr(ZipInfo("manifest.json"), serialized(manifest), compress_type=ZIP_DEFLATED)
    release = {field: manifest[field] for field in ("id", "version", "host_api", "export_tool")}
    if any(item["id"] == release["id"] and item["version"] == version for item in releases):
        raise ValueError("Plugin releases are immutable")
    release["sha256"] = hashlib.sha256(bundle.read_bytes()).hexdigest()
    (output / "plugin-catalog-v1.json").write_bytes(serialized([*releases, release]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--previous", type=Path)
    parser.add_argument("--source", type=Path, default=ROOT / "plugins" / "festival_activities")
    parser.add_argument("--ui", type=Path, help="directory containing the built index.js and optional index.css")
    parser.add_argument("--worker", default="./cmd/festival-plugin", help="Go package implementing the plugin worker")
    args = parser.parse_args()
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}", args.version):
        parser.error("Plugin version must be numeric major.minor.patch")
    if args.source.resolve() != ROOT / "plugins" / "festival_activities" and (args.ui is None or args.worker == "./cmd/festival-plugin"):
        parser.error("Custom plugin sources require --ui and --worker")
    run(args.version, args.output, args.previous, args.source, args.ui, args.worker)
