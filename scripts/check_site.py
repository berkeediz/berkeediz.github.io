from __future__ import annotations

from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlparse
import sys

ROOT = Path("_site")
REQUIRED = [
    "index.html",
    "cv.html",
    "ulastirma.html",
    "ulastirma/braess-paradoksu.html",
    "ulastirma/yolov8-arac-tespiti.html",
    "ulastirma/kaza-kaynakli-serit-kapanmasi.html",
    "ulastirma/ulasimdan-ilginc-notlar.html",
    "statik-analiz.html",
    "statik-analiz/betonarme-tasiyici-sistem-analizi.html",
    "statik-analiz/autocad-rehberi.html",
    "sap2000/index.html",
    "sap2000/01-giris-ve-arayuz.html",
    "sap2000/02-malzeme-ve-kesit.html",
    "sap2000/03-modelleme-temelleri.html",
    "sap2000/04-yuk-tanimlari-ve-kombinasyonlar.html",
    "sap2000/05-analiz-ayarlari.html",
    "sap2000/06-sonuc-okuma-ve-kontroller.html",
    "sap2000/07-pratik-ipuclari-ve-hatalar.html",
    "sap2000/sap2000-guide.js",
    "sap2000/search-index.json",
    "assets/images/sap2000/global-lokal-eksenler.svg",
    "assets/images/sap2000/mesnet-turleri.svg",
    "assets/images/sap2000/moment-release-karsilastirma.svg",
    "assets/images/sap2000/mesh-baglanti-mantigi.svg",
    "assets/images/sap2000/tbdy2018-spektrum-sema.svg",
    "assets/images/sap2000/01-arayuz-ve-birimler.svg",
    "assets/images/sap2000/01-grid-koordinat-duzenleme.svg",
    "assets/images/sap2000/02-malzeme-tanimlama-c30.svg",
    "assets/images/sap2000/02-kesit-rijitlik-carpanlari.svg",
    "assets/images/sap2000/03-mesnet-ve-mafsal-atama.svg",
    "assets/images/sap2000/03-diyafram-ve-mesh-ayarlari.svg",
    "assets/images/sap2000/04-load-patterns-ve-mass-source.svg",
    "assets/images/sap2000/04-yuk-kombinasyonlari.svg",
    "assets/images/sap2000/05-modal-ve-spektrum-ayarlari.svg",
    "assets/images/sap2000/05-pdelta-analiz-tanimi.svg",
    "assets/images/sap2000/06-kuvvet-diyagramlari-m3-v2.svg",
    "assets/images/sap2000/06-base-reactions-ve-tablo-okuma.svg",
    "assets/images/sap2000/07-check-model-ve-analiz-log.svg",
    "planlama.html",
    "planlama/insaat-proje-yonetimi-ve-maliyet-tahmini.html",
    "malzeme-bilimi.html",
    "malzeme-bilimi/kisaca-malzeme-bilimi.html",
    "malzeme-bilimi/beton-teknolojisi.html",
    "assets/favicon.svg",
    "assets/yolo-arac-tespiti.mp4",
    "assets/yolo-arac-tespiti-poster.jpg",
    "assets/berke-ediz-cv-2026-public.pdf",
    "assets/lane-closure-observation.mp4",
    "statik-analiz/assets/Berke_Ediz_Betonarme_Proje_Raporu.pdf",
    "statik-analiz/assets/Yuk_Kombinasyonlari.xlsx",
    "eshot/index.html",
    "eshot-takip.html",
    "eshot/redirect.js",
    "eshot/manifest.json",
    "eshot/sw.js",
    "eshot/icon.svg",
    "eshot/icon-192.png",
    "eshot/icon-512.png",
    "eshot/icon-maskable-512.png",
    "eshot/vendor/leaflet.css",
    "eshot/vendor/leaflet.js",
    "eshot/p0-core.js",
    "eshot/eta-engine.js",
    "eshot/app.js",
    "eshot/data/routes_index.json",
    "eshot/data/stop_routes.json",
    "eshot/data/stops.json",
    "eshot/data/stop_coords.json",
    "robots.txt",
    "sitemap.xml",
]

class References(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.urls: list[str] = []
        self.h1_count = 0
        self.unlabeled_videos = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        data = dict(attrs)
        if tag.lower() == "h1":
            self.h1_count += 1
        if tag.lower() == "video" and not any(
            data.get(key) for key in ("aria-label", "aria-labelledby", "title")
        ):
            self.unlabeled_videos += 1
        for key in ("href", "src", "poster"):
            value = data.get(key)
            if value:
                self.urls.append(value)

def fail(message: str) -> None:
    print(f"ERROR: {message}")
    raise SystemExit(1)

if not ROOT.is_dir():
    fail("Quarto output directory _site was not created.")

missing = [item for item in REQUIRED if not (ROOT / item).is_file()]
if missing:
    fail("Required rendered files are missing: " + ", ".join(missing))

html_files = list(ROOT.rglob("*.html"))
if not html_files:
    fail("No HTML pages were rendered.")

broken: list[str] = []
public_shared_data_hits: list[str] = []
unlabeled_videos: list[str] = []

for page in html_files:
    raw = page.read_text(encoding="utf-8", errors="replace")
    # The jointly prepared 3,896-vehicle dataset is intentionally not public.
    if any(token in raw for token in ("3.896", "3,896", "3896", "1.535", "1,535", "1.449", "1,449", "912 taşıt")):
        public_shared_data_hits.append(str(page.relative_to(ROOT)))

    parser = References()
    parser.feed(raw)
    if page == ROOT / "index.html" and parser.h1_count != 1:
        fail(f"Homepage must contain exactly one H1 heading; found {parser.h1_count}.")
    if parser.unlabeled_videos:
        unlabeled_videos.append(str(page.relative_to(ROOT)))
    for value in parser.urls:
        value = value.strip()
        if not value or value.startswith("#"):
            continue
        parsed = urlparse(value)
        if parsed.scheme or parsed.netloc:
            continue
        path = unquote(parsed.path)
        if not path:
            continue
        if path.startswith("/"):
            target = ROOT / path.lstrip("/")
        else:
            target = page.parent / path
        target = target.resolve()
        if target.is_file():
            continue
        if target.is_dir() and (target / "index.html").is_file():
            continue
        if not target.suffix and (target.with_suffix(".html")).is_file():
            continue
        broken.append(f"{page.relative_to(ROOT)} -> {value}")

if public_shared_data_hits:
    fail("Joint dataset indicators were found in public pages: " + ", ".join(public_shared_data_hits))
if unlabeled_videos:
    fail("Videos without an accessible label were found on: " + ", ".join(unlabeled_videos))
if broken:
    fail("Broken local HTML references:\n" + "\n".join(broken[:100]))

index = (ROOT / "index.html").read_text(encoding="utf-8", errors="replace")
if "Mühendislik Portfolyosu" not in index or "Berke Ediz" not in index:
    fail("Homepage identity/content check failed.")

import json

routes_index_path = ROOT / "eshot/data/routes_index.json"
try:
    routes_index = json.loads(routes_index_path.read_text(encoding="utf-8"))
except Exception as exc:
    fail(f"Failed to parse eshot/data/routes_index.json: {exc}")

if not isinstance(routes_index, list) or len(routes_index) < 400:
    fail(f"Unexpected route count in eshot/data/routes_index.json: {len(routes_index) if isinstance(routes_index, list) else type(routes_index)}")

missing_routes: list[str] = []
invalid_routes: list[str] = []
for entry in routes_index:
    rno = str(entry.get("no", "")).strip()
    rfile = ROOT / "eshot/data/routes" / f"{rno}.json"
    if not rfile.is_file():
        missing_routes.append(rno)
        continue
    try:
        robj = json.loads(rfile.read_text(encoding="utf-8"))
        if not isinstance(robj.get("dirs"), dict) or not robj["dirs"]:
            invalid_routes.append(rno)
    except Exception:
        invalid_routes.append(rno)

if missing_routes:
    fail(f"Missing {len(missing_routes)} ESHOT route JSON files in _site/eshot/data/routes/: {', '.join(missing_routes[:20])}")
if invalid_routes:
    fail(f"Invalid ESHOT route JSON structure for: {', '.join(invalid_routes[:20])}")

for svg_file in ROOT.rglob("*.svg"):
    raw_svg = svg_file.read_bytes()
    if raw_svg.startswith(b"\x89PNG"):
        fail(f"SVG file has a binary PNG header instead of vector XML: {svg_file.relative_to(ROOT)}")
    svg_txt = raw_svg.decode("utf-8", errors="replace").lstrip()
    if not (svg_txt.startswith("<svg") or svg_txt.startswith("<?xml")):
        fail(f"SVG file does not start with <svg or <?xml: {svg_file.relative_to(ROOT)}")

sitemap_txt = (ROOT / "sitemap.xml").read_text(encoding="utf-8", errors="replace")
if "https://berkeediz.github.io/eshot/" not in sitemap_txt:
    fail("sitemap.xml is missing https://berkeediz.github.io/eshot/ entry.")

print(f"Validated {len(html_files)} HTML pages, {len(routes_index)} ESHOT route JSONs, SVG integrity, sitemap /eshot/ entry, required project assets, local references and public-data exclusion.")
