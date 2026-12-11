"""Index compact media and apply verified replacements to a rebuilt USB site."""
from __future__ import annotations

import json
import re
import shutil
import sys
from hashlib import sha256
from pathlib import Path, PurePosixPath
from urllib.parse import quote
from zipfile import ZipFile


SOURCE_ZIP = "source/vojtamaur-web-source.zip"
COMPACT_INDEX = "source/COMPACT_MEDIA.json"
RECOVERY_DIR = ".compact-recovery"
SPIRAL_SVG = "images/koncepty-2024-03-21-archimedova-spirala-z-barev-obrazovky.svg"
TEXT_ASSETS = {".html", ".css", ".js", ".mjs", ".svg"}


def digest(path: Path) -> str:
    fingerprint = sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            fingerprint.update(chunk)
    return fingerprint.hexdigest()


def write_index(path: Path, index: dict) -> None:
    path.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def index_compact_media(dist: Path, renamed: dict[str, str]) -> None:
    source_zip = dist / SOURCE_ZIP
    with ZipFile(source_zip) as archive:
        manifest = archive.read("MEDIA_MANIFEST.json")
    assets = {}
    for entry in json.loads(manifest)["files"]:
        original = entry["path"].removeprefix("public/")
        replacement = renamed.get(original, original)
        candidate = dist / replacement
        if candidate.is_file():
            fingerprint = digest(candidate)
            if replacement != original or fingerprint != entry["sha256"]:
                assets[entry["path"]] = {"path": replacement, "sha256": fingerprint}
    write_index(dist / COMPACT_INDEX, {
        "version": 1,
        "source_bundle_sha256": digest(source_zip),
        "source_manifest_sha256": sha256(manifest).hexdigest(),
        "assets": assets,
    })


def rewrite_media_urls(dist: Path, renamed: dict[str, str]) -> None:
    if not renamed:
        return
    paths = {**renamed, **{quote(old): quote(new) for old, new in renamed.items()}}
    choices = "|".join(re.escape(name) for name in sorted(paths, key=len, reverse=True))
    pattern = re.compile(
        r"(?<![\w./:@%+-])(?P<prefix>https://vojtamaur\.cz/|/|(?:\.\.?/)*)"
        rf"(?P<path>{choices})(?=$|[\s\"'?#,)<>&])"
    )
    spiral = renamed.get(SPIRAL_SVG)
    spiral_label = re.compile(
        rf'(<a\b[^>]*\bhref=["\'][^"\']*{re.escape(spiral)}["\'][^>]*>[^<]*)\.svg(</a>)'
    ) if spiral else None
    for file in dist.rglob("*"):
        if file.suffix.lower() not in TEXT_ASSETS or not file.is_file():
            continue
        original = file.read_bytes()
        text = original.decode("utf-8")
        updated = pattern.sub(lambda match: match["prefix"] + paths[match["path"]], text)
        if spiral_label and file.suffix.lower() == ".html":
            updated = spiral_label.sub(r"\1.avif\2", updated)
        if updated != text:
            file.write_bytes(updated.encode("utf-8"))


def contained_file(root: Path, name: str) -> Path:
    relative = PurePosixPath(name)
    target = (root / name).resolve()
    if (
        not relative.parts or relative.is_absolute() or ".." in relative.parts
        or "\\" in name or ":" in name or not target.is_relative_to(root.resolve())
    ):
        raise ValueError(f"Unsafe compact media path: {name}")
    return target


def restore_usb_output(project: Path, dist: Path) -> None:
    recovery = project / RECOVERY_DIR
    index = json.loads((recovery / COMPACT_INDEX).read_bytes())
    source_zip = recovery / SOURCE_ZIP
    if index["version"] != 1 or digest(source_zip) != index["source_bundle_sha256"]:
        raise ValueError("Offline source package checksum mismatch.")
    with ZipFile(source_zip) as archive:
        manifest = archive.read("MEDIA_MANIFEST.json")
        history = archive.read("BUILD_HASH_HISTORY.txt")
    if sha256(manifest).hexdigest() != index["source_manifest_sha256"]:
        raise ValueError("Offline source manifest checksum mismatch.")

    renamed = {}
    restored_originals = {}
    used = {}
    for entry in json.loads(manifest)["files"]:
        source_name = entry["path"]
        old = source_name.removeprefix("public/")
        original = contained_file(project, source_name)
        variant = index["assets"].get(source_name)
        if original.is_file() and digest(original) == entry["sha256"]:
            if variant and variant["path"] != old:
                # Imported Compact HTML may already link to this renamed image.
                restored_originals[variant["path"]] = old
            continue
        if not variant:
            raise ValueError(f"No verified recovered copy: {source_name}")
        candidate = contained_file(recovery / "assets", variant["path"])
        if not candidate.is_file() or digest(candidate) != variant["sha256"]:
            raise ValueError(f"Offline asset checksum mismatch: {source_name}")
        new = variant["path"]
        if not source_name.startswith("public/") or PurePosixPath(new).parent != PurePosixPath(old).parent:
            raise ValueError(f"Compact replacement is outside the original media directory: {new}")
        target = contained_file(dist, new)
        if old != new:
            if target.exists() and digest(target) != variant["sha256"]:
                raise ValueError(f"Offline asset would overwrite a different file: {new}")
            renamed[old] = new
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(candidate, target)
        used[source_name] = variant

    rewrite_media_urls(dist, {**restored_originals, **renamed})
    (dist / "source").mkdir(exist_ok=True)
    shutil.copyfile(source_zip, dist / SOURCE_ZIP)
    write_index(dist / COMPACT_INDEX, {**index, "assets": used})
    (dist / "BUILD_HASH_HISTORY.txt").write_bytes(history)
    print(f"[compact-recovery] restored {len(used)} compact assets; rewrote {len(renamed)} paths.")


def finalize_usb_index(dist: Path) -> None:
    assets = json.loads((dist / COMPACT_INDEX).read_bytes())["assets"]
    renamed = {original.removeprefix("public/"): variant["path"] for original, variant in assets.items()}
    # USB path rewriting can also change the bytes of external HTML media.
    index_compact_media(dist, renamed)


if __name__ == "__main__":
    try:
        dist = Path(sys.argv[1] if len(sys.argv) > 1 else "dist").resolve()
        if "--finalize" in sys.argv[2:]:
            finalize_usb_index(dist)
        else:
            restore_usb_output(Path.cwd(), dist)
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"[compact-recovery] {error}")
