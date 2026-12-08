"""Local image references and a compact, numbered booklet appendix."""
from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit

from booklet_image_layout import pack_tiles


MM = 72 / 25.4


@dataclass
class AppendixImage:
    path: Path
    aspect: float
    drawing: object = None
    number: int = 0


def image_records(entries, filters):
    """Yield the actual image FILE records, excluding code examples."""
    for entry in entries:
        in_code = False
        lines = entry.body.splitlines()
        for index, line in enumerate(lines):
            if line.strip() == "[CODE BLOCK]":
                in_code = True
            elif line.strip() == "[/CODE BLOCK]":
                in_code = False
            elif not in_code and line.strip() == "[MEDIA: image]":
                details, _ = filters.compact_detail_lines(lines, index + 1)
                raw = next((line[6:] for line in details if line.startswith("FILE: ")), None)
                if not raw:
                    continue
                yield raw


def local_image_path(media_dir, raw, *, require_file=True):
    repeated = re.fullmatch(r"(.+?)\s+\[(.+)\]", raw.strip())
    cleaned = repeated[1] if repeated and repeated[1] == repeated[2] else raw.strip()
    url = urlsplit(cleaned.replace("\\", "/"))
    if ((url.scheme and url.scheme not in {"http", "https"}) or
            ((url.scheme or url.netloc) and url.hostname not in {"vojtamaur.cz", "www.vojtamaur.cz"})):
        raise ValueError(f"Image appendix needs a local site image: {raw}")
    path = (media_dir / unquote(url.path).lstrip("/")).resolve()
    if not path.is_relative_to(media_dir) or (require_file and not path.is_file()):
        raise ValueError(f"Image appendix file missing: {raw}. Check --media-dir ({media_dir}).")
    return path


def chronological_image_paths(entries, filters, media_dir):
    """Seed IDs from article dates; the persistent index handles later additions."""
    media_dir = media_dir.resolve()
    chronological = sorted(entries, key=lambda entry: (entry.metadata["DATE"], entry.metadata["SLUG"],
                                                        entry.metadata["LANGUAGE"]))
    return list(dict.fromkeys("/" + local_image_path(media_dir, raw, require_file=False).relative_to(media_dir).as_posix()
                             for raw in image_records(chronological, filters)))


def collect_images(entries, filters, media_dir, *, numbers=None):
    from PIL import Image, ImageOps

    media_dir = media_dir.resolve()
    images = []
    by_path = {}
    references = {}
    for raw in image_records(entries, filters):
        filename = filters.compact_token(raw.replace("\\", "/").rsplit("/", 1)[-1])
        path = local_image_path(media_dir, raw)
        if path not in by_path:
            try:
                drawing = None
                if path.suffix.lower() == ".svg":
                    from svglib.svglib import svg2rlg
                    drawing = svg2rlg(str(path))
                    if drawing is None or drawing.width <= 0 or drawing.height <= 0:
                        raise ValueError("Invalid SVG dimensions")
                    width, height = drawing.width, drawing.height
                else:
                    with Image.open(path) as image:
                        with ImageOps.exif_transpose(image) as oriented:
                            oriented.load()
                            width, height = oriented.size
                key = "/" + path.relative_to(media_dir).as_posix()
                number = numbers[key] if numbers is not None else len(images) + 1
                images.append(AppendixImage(path, width / height, drawing, number))
            except (OSError, ValueError) as exc:
                raise ValueError(f"Image appendix cannot read {path}: {exc}") from exc
            by_path[path] = number
        references[filename] = by_path[path]
    images.sort(key=lambda image: image.number)
    return images, references


def add_references(line, references):
    """Annotate one actual media record supplied by the compact serializer."""
    match = re.match(r"^\[img:((?:\\.|[^\\|\]])*)(?=[|\]])", line)
    if match and match[1] in references:
        return f"[img:{references[match[1]]:03d}|" + line[5:]
    return line


def render_appendix(path, images, *, lang, start_page, font_name, image_size_mm):
    from PIL import Image, ImageOps
    from reportlab.graphics import renderPDF
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from reportlab.pdfgen.canvas import Canvas

    width, height = 148 * MM, 210 * MM
    margin = 7 * MM
    top = height - margin - 24
    label_width = max((stringWidth(f"[img:{image.number:03d}]", font_name, 6) for image in images), default=0)
    pages = pack_tiles([image.aspect for image in images], width - 2 * margin,
                       top - margin, image_size_mm * MM, label_width=label_width)
    canvas = Canvas(str(path), pagesize=(width, height), pageCompression=1)
    title, legend = (("Obrazová příloha", "Obrázky v příloze najdete podle čísel uvedených v textu.") if lang == "cs" else
                     ("Image appendix", "Use the numbers in the text to find the images in the appendix."))
    for page_index, tiles in enumerate(pages):
        canvas.setFont(font_name, 9)
        canvas.drawString(margin, height - margin - 7, title)
        canvas.setFont(font_name, 6)
        canvas.drawRightString(width - margin, height - margin - 7, legend)
        for index, x, y, image_width, image_height in tiles:
            image = images[index]
            left, bottom = margin + x, top - y - image_height
            if image.drawing is not None:
                canvas.saveState()
                canvas.translate(left, bottom)
                canvas.scale(image_width / image.drawing.width, image_height / image.drawing.height)
                renderPDF.draw(image.drawing, canvas, 0, 0)
                canvas.restoreState()
            else:
                with Image.open(image.path) as opened:
                    if getattr(opened, "is_animated", False):
                        opened.seek(opened.n_frames // 2)
                    with ImageOps.exif_transpose(opened) as oriented:
                        rgba = oriented.convert("RGBA")
                # 240 dpi keeps small thumbnails sharp, with a bounded PDF size.
                rgba.thumbnail((max(1, round(image_width / 72 * 240)),
                                max(1, round(image_height / 72 * 240))), Image.Resampling.LANCZOS)
                with Image.new("RGB", rgba.size, "white") as flattened:
                    flattened.paste(rgba, mask=rgba.getchannel("A"))
                    data = BytesIO()
                    flattened.save(data, format="JPEG", quality=88, subsampling=0)
                rgba.close()
                canvas.drawImage(ImageReader(data), left, bottom, image_width, image_height)
            canvas.setFont(font_name, 6)
            canvas.drawCentredString(left + image_width / 2, bottom - 7, f"[img:{image.number:03d}]")
        canvas.setFont("Helvetica", 6)
        canvas.drawCentredString(width / 2, 4 * MM, str(start_page + page_index))
        canvas.showPage()
    canvas.save()
    return len(pages)
