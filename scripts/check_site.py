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
    "ulastirma/yolov8-arac-tespiti.html",
    "ulastirma/ulastirma-trivia.html",
    "ulastirma/kaza-kaynakli-serit-kapanmasi.html",
    "ulastirma/ulasimdan-ilginc-notlar.html",
    "statik-analiz.html",
    "statik-analiz/betonarme-tasiyici-sistem-analizi.html",
    "statik-analiz/autocad-rehberi.html",
    "malzeme-bilimi.html",
    "malzeme-bilimi/beton-teknolojisi.html",
    "assets/yolo-arac-tespiti.mp4",
    "assets/yolo-arac-tespiti-poster.jpg",
    "assets/lane-closure-observation.mp4",
    "statik-analiz/assets/Berke_Ediz_Betonarme_Proje_Raporu.pdf",
    "statik-analiz/assets/Yuk_Kombinasyonlari.xlsx",
    "robots.txt",
    "sitemap.xml",
]

class References(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.urls: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        data = dict(attrs)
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

for page in html_files:
    raw = page.read_text(encoding="utf-8", errors="replace")
    # The jointly prepared 3,896-vehicle dataset is intentionally not public.
    if any(token in raw for token in ("3.896", "3,896", "3896", "1.535", "1,535", "1.449", "1,449", "912 taşıt")):
        public_shared_data_hits.append(str(page.relative_to(ROOT)))

    parser = References()
    parser.feed(raw)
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
if broken:
    fail("Broken local HTML references:\n" + "\n".join(broken[:100]))

index = (ROOT / "index.html").read_text(encoding="utf-8", errors="replace")
if "Mühendislik Portfolyosu" not in index or "Berke Ediz" not in index:
    fail("Homepage identity/content check failed.")

quiz = (ROOT / "ulastirma/ulastirma-trivia.html").read_text(encoding="utf-8", errors="replace")
if "quiz-next" not in quiz or "Sonucu gör" not in quiz:
    fail("Interactive transport quiz content is missing.")

print(f"Validated {len(html_files)} HTML pages, required project assets, local references and public-data exclusion.")
