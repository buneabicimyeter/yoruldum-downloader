import json
import os
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile

REPO = "buneabicimyeter/yoruldum-downloader"
BRANCH = "main"
ZIP_URL = f"https://codeload.github.com/{REPO}/zip/refs/heads/{BRANCH}"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEEP = {"host/host.bat", "host/host-manifest.json"}
SKIP_DIRS = {".git"}
CREATE_NO_WINDOW = 0x08000000


def _last_line(data, fallback):
    lines = data.decode("utf-8", "replace").strip().splitlines()
    return lines[-1] if lines else fallback


def _git_update():
    try:
        result = subprocess.run(["git", "-C", ROOT, "pull", "--ff-only"], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300,
                                creationflags=CREATE_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": str(exc)}
    if result.returncode != 0:
        return {"ok": False, "error": _last_line(result.stderr, f"git kod {result.returncode}")}
    return {"ok": True, "method": "git"}


def _read_manifest(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _zip_update():
    with tempfile.TemporaryDirectory(prefix="yoruldum-update-") as tmp:
        archive = os.path.join(tmp, "update.zip")
        request = urllib.request.Request(ZIP_URL, headers={"User-Agent": "yoruldum-downloader-updater"})
        with urllib.request.urlopen(request, timeout=120) as response, open(archive, "wb") as out:
            shutil.copyfileobj(response, out)

        extract = os.path.join(tmp, "x")
        with zipfile.ZipFile(archive) as zf:
            base = os.path.realpath(extract)
            for name in zf.namelist():
                target = os.path.realpath(os.path.join(extract, name))
                if os.path.commonpath([base, target]) != base:
                    raise RuntimeError("Güncelleme arşivi geçersiz.")
            zf.extractall(extract)

        tops = [d for d in os.listdir(extract) if os.path.isdir(os.path.join(extract, d))]
        if len(tops) != 1:
            raise RuntimeError("Güncelleme arşivi geçersiz.")
        source = os.path.join(extract, tops[0])

        new = _read_manifest(os.path.join(source, "manifest.json"))
        old = _read_manifest(os.path.join(ROOT, "manifest.json"))
        if not new or (old and new.get("name") != old.get("name")):
            raise RuntimeError("Güncelleme arşivi bu eklentiye ait değil.")

        for folder, dirs, files in os.walk(source):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            rel_dir = os.path.relpath(folder, source)
            for file in files:
                rel = os.path.normpath(os.path.join(rel_dir, file)).replace("\\", "/")
                if rel in KEEP:
                    continue
                dest = os.path.join(ROOT, rel)
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                shutil.copy2(os.path.join(folder, file), dest)
        return {"ok": True, "method": "zip", "version": str(new.get("version", ""))}


def update():
    if os.path.isdir(os.path.join(ROOT, ".git")) and shutil.which("git"):
        return _git_update()
    try:
        return _zip_update()
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
