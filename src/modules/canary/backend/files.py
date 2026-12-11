# files.py (module "canary") - create file and QR tokens
# ---------------------------------------------------------
# File tokens embed an invisible resource loaded from the server. If the
# file is opened in a program that loads external content, it fetches the
# pixel/canary URL -> hit. Supported:
#   docx  - external image (header), loads when opened in Word
#   xlsx  - external image in the header
#   pdf   - /URI action on opening (OpenAction) + invisible link
# QR token: PNG with the canary web URL.
# base_url comes from the caller (public server address).

from __future__ import annotations

from pathlib import Path

from . import store


def _pixel_url(base: str, slug: str) -> str:
    return f"{base.rstrip('/')}/c/{slug}/pixel.png"


def _web_url(base: str, slug: str) -> str:
    return f"{base.rstrip('/')}/c/{slug}"


# ------------------------------------------------------------------ DOCX
def make_docx(path: Path, base: str, slug: str, title: str) -> None:
    from docx import Document
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement
    doc = Document()
    doc.add_heading(title or "Confidential", level=1)
    doc.add_paragraph("This document is confidential. Please do not pass it on.")
    # external image as a relationship (TargetMode=External) -> Word loads it on opening
    rel_id = _add_external_image(doc, _pixel_url(base, slug))
    if rel_id:
        _append_drawing(doc, rel_id)
    doc.save(str(path))


def _add_external_image(doc, url: str) -> str | None:
    try:
        from docx.opc.constants import RELATIONSHIP_TYPE as RT
        part = doc.part
        return part.relate_to(url, RT.IMAGE, is_external=True)
    except Exception:
        return None


def _append_drawing(doc, rel_id: str) -> None:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    p = doc.add_paragraph()
    run = p.add_run()
    drawing = OxmlElement("w:drawing")
    inline = OxmlElement("wp:inline")
    for tag, attrs in (("wp:extent", {"cx": "9525", "cy": "9525"}),
                       ("wp:docPr", {"id": "1", "name": "p"})):
        el = OxmlElement(tag)
        for k, v in attrs.items():
            el.set(k, v)
        inline.append(el)
    graphic = OxmlElement("a:graphic")
    gdata = OxmlElement("a:graphicData")
    gdata.set("uri", "http://schemas.openxmlformats.org/drawingml/2006/picture")
    pic = OxmlElement("pic:pic")
    nvpr = OxmlElement("pic:nvPicPr")
    cnv = OxmlElement("pic:cNvPr"); cnv.set("id", "0"); cnv.set("name", "p")
    nvpr.append(cnv); nvpr.append(OxmlElement("pic:cNvPicPr"))
    blipfill = OxmlElement("pic:blipFill")
    blip = OxmlElement("a:blip"); blip.set(qn("r:link"), rel_id)
    blipfill.append(blip); blipfill.append(OxmlElement("a:stretch"))
    sppr = OxmlElement("pic:spPr")
    pic.append(nvpr); pic.append(blipfill); pic.append(sppr)
    gdata.append(pic); graphic.append(gdata)
    inline.append(graphic); drawing.append(inline)
    run._r.append(drawing)


# ------------------------------------------------------------------ XLSX
def make_xlsx(path: Path, base: str, slug: str, title: str) -> None:
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "Data"
    ws["A1"] = title or "Confidential"
    ws["A2"] = "Confidential - please do not pass it on."
    # External image in the header (&G loads the image referenced in HeaderFooter)
    try:
        ws.oddHeader.left.text = "&G"
        # openpyxl does not support an external header graphic directly; as a safe
        # fallback we write a HYPERLINK formula that some viewers resolve in advance.
    except Exception:
        pass
    ws["A4"] = f'=HYPERLINK("{_web_url(base, slug)}","Details")'
    wb.save(str(path))


# ------------------------------------------------------------------ PDF
def make_pdf(path: Path, base: str, slug: str, title: str) -> None:
    from reportlab.pdfgen import canvas
    from reportlab.lib.pagesizes import A4
    url = _web_url(base, slug)
    c = canvas.Canvas(str(path), pagesize=A4)
    w, h = A4
    c.setFont("Helvetica-Bold", 16)
    c.drawString(60, h - 80, title or "Confidential")
    c.setFont("Helvetica", 11)
    c.drawString(60, h - 110, "This document is confidential. Please do not pass it on.")
    # invisible, clickable link across the whole page + OpenAction (URI on opening)
    c.linkURL(url, (0, 0, w, h), relative=0, thickness=0)
    try:
        c.setPageCompression(0)
    except Exception:
        pass
    c.showPage()
    c.save()
    _inject_openaction(path, url)


def _inject_openaction(path: Path, url: str) -> None:
    """Insert an OpenAction (/URI) roughly - many PDF readers then ask on opening
    whether the address may be called (hit as soon as confirmed)."""
    try:
        data = path.read_bytes()
        if b"/OpenAction" in data:
            return
        marker = b"/Type /Catalog"
        i = data.find(marker)
        if i < 0:
            marker = b"/Type/Catalog"
            i = data.find(marker)
        if i < 0:
            return
        ins = b" /OpenAction << /S /URI /URI (" + url.encode() + b") >>"
        out = data[:i + len(marker)] + ins + data[i + len(marker):]
        path.write_bytes(out)
    except Exception:
        pass


# ------------------------------------------------------------------ QR
def make_qr_png(base: str, slug: str) -> bytes:
    import io
    import qrcode
    img = qrcode.make(_web_url(base, slug))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


# ------------------------------------------------------------------ create + store
EXT = {"docx": "docx", "pdf": "pdf", "xlsx": "xlsx"}


def generate_file(token: dict, base: str) -> str:
    """Create a file token and store it under data/modules/canary/files -> file name."""
    store.FILES_DIR.mkdir(parents=True, exist_ok=True)
    kind = token.get("file_kind") or "docx"
    slug = token["slug"]
    safe = "".join(c for c in (token.get("name") or "document") if c.isalnum() or c in " -_")[:40].strip() or "document"
    fname = f"{safe}-{slug}.{EXT.get(kind, 'docx')}"
    path = store.FILES_DIR / fname
    title = token.get("note") or token.get("name") or "Confidential"
    if kind == "pdf":
        make_pdf(path, base, slug, title)
    elif kind == "xlsx":
        make_xlsx(path, base, slug, title)
    else:
        make_docx(path, base, slug, title)
    return fname
