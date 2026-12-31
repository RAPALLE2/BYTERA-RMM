# attachments.py (module "ai")
# ----------------------------
# Files in the AI chat. The browser only sends the token of an attachment (stored in the
# space of the sender, module "spaces"); here the file is turned into something the AI
# can read:
#
#   image          -> image block (large ones are scaled down, HEIC/BMP/TIFF ... -> JPEG)
#   video          -> several frames spread over the whole length + length and format
#                     (the chat APIs do not take videos; needs ffmpeg, comes with the module)
#   PDF            -> Anthropic: the PDF itself; others: the text of the pages
#   Word/Excel/PowerPoint/OpenDocument -> text
#   ZIP/TAR        -> file list + content of the text files in it
#   text of any kind (code, logs, CSV, JSON ...) -> text
#   everything else -> name, type and size, so the AI at least knows about it
#
# Limits protect the server (zip bombs) and the context of the model.

from __future__ import annotations

import base64
import html
import io
import mimetypes
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import zipfile
from collections import OrderedDict
from pathlib import Path

MAX_SIDE = 1568                  # px, more brings nothing for current models
MAX_IMAGE = 3_500_000            # bytes, image APIs refuse about 5 MB of base64
MAX_TEXT = 200_000               # characters per file
MAX_ZIP_FILES = 40               # text files read out of an archive
MAX_ZIP_LIST = 300
MAX_PDF = 20 * 1024 * 1024
FRAMES = 8
OFFICE = {".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp"}

_cache: "OrderedDict[tuple, list]" = OrderedDict()
_lock = threading.Lock()


class AttachmentError(Exception):
    pass


# Neutral parts: {"t": "text", "text"} | {"t": "image", "mime", "data"} | {"t": "pdf", "name", "data"}
def _txt(s: str) -> dict:
    return {"t": "text", "text": s}


def _size(n: int) -> str:
    return f"{n / 1048576:.1f} MB" if n >= 1048576 else f"{max(1, round(n / 1024))} KB"


# ------------------------------------------------------------------ images
def _image(data: bytes) -> dict:
    from PIL import Image, ImageOps, UnidentifiedImageError
    try:
        src = Image.open(io.BytesIO(data))
    except UnidentifiedImageError:
        raise AttachmentError("this is not a valid image")
    with src as im:
        fmt = (im.format or "").lower()
        if fmt in ("png", "jpeg", "gif", "webp") and max(im.size) <= MAX_SIDE and len(data) <= MAX_IMAGE:
            return {"t": "image", "mime": f"image/{fmt}", "data": base64.b64encode(data).decode()}
        if im.width * im.height > 120_000_000:
            raise AttachmentError("the image has too many pixels")
        im = ImageOps.exif_transpose(im)
        im.thumbnail((MAX_SIDE, MAX_SIDE))
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA")
            bg = Image.new("RGB", im.size, "white")
            bg.paste(im, mask=im.getchannel("A"))
            im = bg
        out = io.BytesIO()
        im.convert("RGB").save(out, "JPEG", quality=85)
    return {"t": "image", "mime": "image/jpeg", "data": base64.b64encode(out.getvalue()).decode()}


# ------------------------------------------------------------------ video
def _ffmpeg() -> str | None:
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def _video(p: Path, name: str) -> list[dict]:
    exe = _ffmpeg()
    if not exe:
        return [_txt(f"[Video “{name}”: ffmpeg is missing on the server, no frames available]")]
    # -protocol_whitelist file: a manipulated playlist must not open addresses in the network.
    base = [exe, "-hide_banner", "-nostdin", "-protocol_whitelist", "file"]
    info = subprocess.run([*base, "-i", str(p)], capture_output=True, timeout=30).stderr.decode("utf-8", "replace")
    m = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", info)
    secs = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else 0.0
    dim = re.search(r"Video: .*?(\d{2,5}x\d{2,5})", info)
    audio = "Audio:" in info
    parts: list[dict] = []
    n = FRAMES if secs > 2 else 3
    with tempfile.TemporaryDirectory(prefix="rmm-ai-") as tmp:
        for i in range(n):
            at = secs * (i + 0.5) / n
            out = Path(tmp) / f"{i}.jpg"
            try:
                subprocess.run([*base, "-ss", f"{at:.2f}", "-i", str(p), "-frames:v", "1", "-vf",
                                "scale='min(1024,iw)':-2", "-q:v", "4", str(out)], capture_output=True, timeout=60)
            except subprocess.TimeoutExpired:
                continue
            if out.is_file() and out.stat().st_size:
                parts += [_txt(f"Frame at {int(at // 60)}:{at % 60:04.1f}"), _image(out.read_bytes())]
    if not parts:
        raise AttachmentError("no picture could be read from the video")
    head = (f"[Video “{name}”, length {int(secs // 60)}:{int(secs % 60):02d}" + (f", {dim[1]}" if dim else "")
            + (", with sound (the sound is not included)" if audio else ", without sound")
            + f". {len(parts) // 2} frames follow in order.]")
    return [_txt(head), *parts]


# ------------------------------------------------------------------ documents
def _pdf_text(data: bytes) -> str:
    from pypdf import PdfReader
    out, n = [], 0
    reader = PdfReader(io.BytesIO(data))
    for i, page in enumerate(reader.pages):
        t = (page.extract_text() or "").strip()
        out.append(f"--- page {i + 1} ---\n{t}")
        n += len(t)
        if n > MAX_TEXT:
            break
    return "\n".join(out) if n else ""


def _member(z: zipfile.ZipFile, name: str, limit: int) -> bytes:
    """Read at most `limit` bytes - the size in the header can lie."""
    with z.open(name) as f:
        return f.read(limit)


def _strip_xml(xml: str) -> str:
    xml = re.sub(r"<(?:w:tab|text:tab)[^>]*/>", "\t", xml)
    xml = re.sub(r"</(?:w:p|a:p|text:p|text:h|w:tr|table:table-row)>|<(?:w:br|text:line-break)[^>]*/>", "\n", xml)
    xml = re.sub(r"</(?:w:tc|table:table-cell)>", "\t", xml)
    return re.sub(r"\n{3,}", "\n\n", html.unescape(re.sub(r"<[^>]+>", "", xml))).strip()


def _office(data: bytes, ext: str) -> str:
    lim = 30_000_000
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = z.namelist()

        def rd(n):
            return _member(z, n, lim).decode("utf-8", "replace")

        def num(n):
            return int(re.sub(r"\D", "", n.rsplit("/", 1)[-1]) or 0)
        if ext == ".docx":
            return _strip_xml(rd("word/document.xml"))
        if ext == ".pptx":
            slides = sorted((n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)), key=num)
            return "\n\n".join(f"--- slide {i + 1} ---\n{_strip_xml(rd(n))}" for i, n in enumerate(slides[:200]))
        if ext == ".xlsx":
            shared = [html.unescape("".join(re.findall(r"<t[^>]*>([^<]*)</t>", s))) for s in
                      re.findall(r"<si>(.*?)</si>", rd("xl/sharedStrings.xml"), re.S)] if "xl/sharedStrings.xml" in names else []
            titles = re.findall(r"<sheet [^>]*?name=\"([^\"]*)\"", rd("xl/workbook.xml")) if "xl/workbook.xml" in names else []
            out = []
            sheets = sorted((n for n in names if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n)), key=num)
            for i, n in enumerate(sheets[:50]):
                rows = []
                for row in re.findall(r"<row[^>]*>(.*?)</row>", rd(n), re.S):
                    cells = []
                    for ref, attrs, inner in re.findall(r"<c r=\"([A-Z]+)\d+\"([^>]*?)(?:/>|>(.*?)</c>)", row, re.S):
                        col = 0
                        for ch in ref:
                            col = col * 26 + ord(ch) - 64
                        v = re.search(r"<v>([^<]*)</v>", inner or "") or re.search(r"<t[^>]*>([^<]*)</t>", inner or "")
                        val = html.unescape(v[1]) if v else ""
                        if 't="s"' in attrs and val.isdigit() and int(val) < len(shared):
                            val = shared[int(val)]
                        cells += [""] * (min(col, 200) - 1 - len(cells)) + [val]
                    rows.append("\t".join(cells))
                out.append(f"--- sheet {html.unescape(titles[i]) if i < len(titles) else i + 1} ---\n" + "\n".join(rows))
            return "\n\n".join(out)
        return _strip_xml(rd("content.xml"))


def _plain(data: bytes, cut: bool = False) -> str | None:
    """Text of any encoding - or None for binary files. cut = only the beginning was read."""
    head = data[:8192]
    if head.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", "replace")
    if b"\x00" in head:
        return None
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as e:
        if cut and e.start >= len(data) - 4:                    # cut in the middle of a character
            return data.decode("utf-8", "ignore")
    ctrl = sum(1 for c in head if c < 9 or 13 < c < 32)
    return data.decode("cp1252", "replace") if ctrl < len(head) * 0.02 else None


def _archive(p: Path, name: str) -> list[dict]:
    entries: list[tuple[str, int]] = []
    texts: list[str] = []
    left = MAX_TEXT

    def take(fn: str, size: int, read) -> None:
        nonlocal left
        entries.append((fn, size))
        if len(texts) >= MAX_ZIP_FILES or left <= 0 or size > 5_000_000:
            return
        n = min(left * 4, 2_000_000)
        t = _plain(read(n), cut=size > n)
        if t:
            t = t[:left]
            left -= len(t)
            texts.append(f"===== {fn} =====\n{t}")

    secret = False
    if zipfile.is_zipfile(p):
        with zipfile.ZipFile(p) as z:
            infos = [i for i in z.infolist() if not i.is_dir()]
            total = len(infos)
            for i in infos[:5000]:
                if i.flag_bits & 1:
                    secret = True
                    entries.append((i.filename, i.file_size))
                else:
                    take(i.filename, i.file_size, lambda n, i=i: _member(z, i.filename, n))
    else:
        total = 0
        with tarfile.open(p) as tf:
            for m in tf:                                   # streaming, nothing is unpacked to disk
                if m.isfile():
                    total += 1
                    take(m.name, m.size, lambda n, m=m: tf.extractfile(m).read(n))
                if total >= 5000:
                    break
    listing = "\n".join(f"{fn} ({_size(s)})" for fn, s in entries[:MAX_ZIP_LIST])
    if total > MAX_ZIP_LIST:
        listing += f"\n… and {total - MAX_ZIP_LIST} more"
    out = f"[Archive “{name}” with {total} files" + (", password protected" if secret else "") + f"]\n{listing}"
    if texts:
        out += f"\n\nContent of the text files ({len(texts)}):\n\n" + "\n\n".join(texts)
    return [_txt(out)]


# ------------------------------------------------------------------ one file
def _convert(p: Path, name: str, mime: str, native_pdf: bool) -> list[dict]:
    ext = Path(name).suffix.lower()
    size = p.stat().st_size
    if mime.startswith("image/") and ext != ".svg" and "svg" not in mime:
        return [_txt(f"[Image “{name}”]"), _image(p.read_bytes())]
    if mime.startswith("video/"):
        return _video(p, name)
    if ext == ".pdf" or mime == "application/pdf":
        data = p.read_bytes()
        if native_pdf and size <= MAX_PDF:
            return [{"t": "pdf", "name": name, "data": base64.b64encode(data).decode()}]
        text = _pdf_text(data)
        return [_txt(f"[PDF “{name}”]\n{text[:MAX_TEXT]}" if text else
                     f"[PDF “{name}” ({_size(size)}) contains no text, probably a scan]")]
    if ext in OFFICE and zipfile.is_zipfile(p):
        text = _office(p.read_bytes(), ext)
    elif zipfile.is_zipfile(p) or ext in (".tar", ".tgz", ".gz", ".xz", ".bz2") and tarfile.is_tarfile(p):
        return _archive(p, name)
    else:
        with p.open("rb") as f:
            text = _plain(f.read(MAX_TEXT * 4), cut=size > MAX_TEXT * 4)
    if text is None:
        return [_txt(f"[File “{name}”, type {mime or 'unknown'}, {_size(size)} - binary, the content cannot be read]")]
    cut = len(text) > MAX_TEXT or (ext not in OFFICE and size > MAX_TEXT * 4)
    return [_txt(f"[File “{name}”, {_size(size)}{', shortened' if cut else ''}]\n{text[:MAX_TEXT]}")]


def _find(token: str) -> tuple[Path, str]:
    from app import modules
    if not modules.is_enabled("spaces"):
        raise AttachmentError("the module “Spaces” is off")
    store = modules.use("spaces", "store")
    sh = store.share_by_token(token)
    # Only real attachments: a share link in a message must not become a way to files.
    if not sh or sh.get("kind") != "attachment":
        raise AttachmentError("the file no longer exists")
    p = store.space_dir(sh["space_id"])
    for seg in [s for s in sh["path"].split("/") if s]:
        p = p / store.safe_segment(seg)
    if not p.is_file():
        raise AttachmentError("the file no longer exists")
    return p, sh["name"]


def load(token: str, native_pdf: bool) -> list[dict]:
    try:
        p, name = _find(token)
    except (AttachmentError, PermissionError) as e:
        return [_txt(f"[Attachment not available: {e}]")]
    key = (token, native_pdf, p.stat().st_mtime_ns)
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    mime = mimetypes.guess_type(name)[0] or ""
    if not mime and Path(name).suffix.lower() in (".mkv", ".heic", ".webp"):
        mime = {".mkv": "video/x-matroska", ".heic": "image/heic", ".webp": "image/webp"}[Path(name).suffix.lower()]
    if Path(name).suffix.lower() in (".ts", ".mts"):       # TypeScript, not MPEG transport stream
        mime = "text/plain"
    try:
        parts = _convert(p, name, mime, native_pdf)
    except Exception as e:                                 # a broken file must not stop the chat
        print(f"[ai] attachment {name}: {type(e).__name__}: {e}")
        parts = [_txt(f"[File “{name}” could not be read: {e or type(e).__name__}]")]
    with _lock:
        _cache[key] = parts
        while len(_cache) > 12:
            _cache.popitem(last=False)
    return parts


# ------------------------------------------------------------------ message formats
# Older messages carry images as [[space-img:<token>|<name>]] inside the text.
MARK = re.compile(r"\[\[space-img:([A-Za-z0-9_-]+)\|[^\]]*\]\]")


def build(message: dict, anthropic: bool, native_pdf: bool) -> dict:
    """Message {role, content, attachments} -> message in the format of the API."""
    text = message["content"] or ""
    tokens = [a for a in message.get("attachments") or []] if message["role"] == "user" else []
    if message["role"] == "user":
        tokens += MARK.findall(text)
        text = MARK.sub("", text).strip()
    if not tokens:
        return {"role": message["role"], "content": message["content"]}
    parts = [x for t in tokens[:20] for x in load(t, native_pdf)]
    if text:
        parts.append(_txt(text))
    out = []
    for x in parts:
        if x["t"] == "text":
            out.append({"type": "text", "text": x["text"]})
        elif x["t"] == "image" and anthropic:
            out.append({"type": "image", "source": {"type": "base64", "media_type": x["mime"], "data": x["data"]}})
        elif x["t"] == "image":
            out.append({"type": "image_url", "image_url": {"url": f"data:{x['mime']};base64,{x['data']}"}})
        else:
            out.append({"type": "document", "title": x["name"],
                        "source": {"type": "base64", "media_type": "application/pdf", "data": x["data"]}})
    if not any(x["type"] != "text" for x in out):
        # Text only: as one string - servers without image support understand that too.
        return {"role": message["role"], "content": "\n\n".join(x["text"] for x in out)}
    return {"role": message["role"], "content": out}
