from __future__ import annotations

import argparse
import re
from pathlib import Path

import mistune
from weasyprint import HTML

SENSITIVE_DATASET_TOKENS = (
    "3.896", "3,896", "3896", "1.535", "1,535", "1.449", "1,449", "912 taşıt"
)

CSS = r"""
@page {
  size: A4;
  margin: 11mm 14mm 15mm 14mm;
  @bottom-center {
    content: "BERKE EDİZ  |  İNŞAAT MÜHENDİSİ";
    font-family: "Noto Serif", "Liberation Serif", serif;
    font-size: 7pt;
    color: #657184;
  }
}
* { box-sizing: border-box; }
body {
  font-family: "Noto Serif", "Liberation Serif", serif;
  font-size: 8.15pt;
  line-height: 1.23;
  color: #252d3a;
  margin: 0;
}
.cv-header {
  display: flex;
  align-items: flex-start;
  gap: 8mm;
  border-bottom: 2px solid #193b68;
  padding: 0 0 5mm 0;
  margin: 0 0 4mm 0;
}
.cv-heading { flex: 1; min-width: 0; }
.cv-header h1 {
  font-size: 23pt;
  color: #173b69;
  line-height: 1;
  margin: 0 0 2mm 0;
  font-weight: 700;
}
.cv-subtitle {
  font-size: 10.2pt;
  color: #475569;
  margin: 0 0 1.2mm 0;
}
.cv-kicker {
  font-size: 8pt;
  font-weight: 700;
  color: #52647a;
  margin: 0 0 2mm 0;
}
.cv-contact {
  font-size: 7.4pt;
  line-height: 1.25;
  margin: 0;
  color: #303846;
}
.cv-contact a, a { color: #244f87; text-decoration: none; }
.cv-photo {
  width: 25mm;
  height: 31mm;
  object-fit: cover;
  display: block;
}
h2 {
  color: #173b69;
  font-size: 10.8pt;
  line-height: 1.12;
  border-bottom: 0.6pt solid #5275a8;
  padding-bottom: 1.1mm;
  margin: 3.4mm 0 1.8mm 0;
  page-break-after: avoid;
}
h2.continued { margin-top: 0; }
h3 {
  color: #26354a;
  font-size: 8.8pt;
  line-height: 1.15;
  margin: 2.3mm 0 0.7mm 0;
  page-break-after: avoid;
}
p { margin: 0 0 1.8mm 0; orphans: 2; widows: 2; }
strong { font-weight: 700; }
em { color: #405879; }
ul, ol { margin: 0.5mm 0 2mm 4.5mm; padding-left: 3mm; }
li { margin: 0 0 0.7mm 0; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 7.1pt;
  line-height: 1.15;
  margin: 1.5mm 0 2mm 0;
}
th, td {
  border: 0.4pt solid #c8d1de;
  padding: 1.2mm 1.4mm;
  vertical-align: top;
}
th { background: #edf2f8; color: #1d385d; text-align: left; }
tr { page-break-inside: avoid; }
.cv-body { page-break-before: auto; }
"""

def read_qmd(path: Path) -> tuple[str, str, str, str]:
    raw = path.read_text(encoding="utf-8")
    match = re.match(r"\A---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)\Z", raw)
    if not match:
        raise ValueError("cv.qmd front matter could not be parsed")
    metadata, body = match.groups()
    title_match = re.search(r'^title:\s*["\']?(.*?)["\']?\s*$', metadata, re.M)
    subtitle_match = re.search(r'^subtitle:\s*["\']?(.*?)["\']?\s*$', metadata, re.M)
    title = title_match.group(1).strip() if title_match else "Özgeçmiş"
    subtitle = subtitle_match.group(1).strip() if subtitle_match else "İnşaat Mühendisi"

    # Guardrail: do not permit the jointly prepared traffic dataset's
    # unpublished totals or lane counts into the public PDF.
    for token in SENSITIVE_DATASET_TOKENS:
        if token in body:
            raise ValueError(f"Public CV source contains a protected dataset token: {token}")

    body_lines = []
    contact_line = None
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("[PDF özgeçmişi indir]"):
            continue
        if stripped.startswith("**İzmir, Türkiye**"):
            contact_line = stripped
            continue
        body_lines.append(line)
    if not contact_line:
        raise ValueError("The public CV contact line is missing")
    return title, subtitle, "\n".join(body_lines), contact_line


def build(source: Path, image_path: Path, output: Path) -> None:
    _, _, markdown_body, contact_line = read_qmd(source)
    if not image_path.is_file():
        raise FileNotFoundError(f"CV profile image not found: {image_path}")

    markdown = mistune.create_markdown(plugins=["table", "strikethrough"])
    body_html = markdown(markdown_body)

    # Mark the carry-over of the technical-project section so the second page
    # never opens with an unexplained project heading.
    carry_heading = "<h3>Altı Katlı Betonarme Yapının Modellenmesi ve Tasarımı · Betonarme II, Ege Üniversitesi</h3>"
    if carry_heading in body_html:
        body_html = body_html.replace(
            carry_heading,
            '<h2 class="continued">Seçili Teknik ve Akademik Çalışmalar - Devam</h2>' + carry_heading,
            1,
        )

    contact_html = markdown(contact_line).strip()
    image_uri = image_path.resolve().as_uri()
    html = f"""<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<title>Berke Ediz - Özgeçmiş</title>
<style>{CSS}</style>
</head>
<body>
<header class="cv-header">
  <div class="cv-heading">
    <h1>BERKE EDİZ</h1>
    <p class="cv-subtitle">İNŞAAT MÜHENDİSİ &nbsp; | &nbsp; Ulaştırma Mühendisliği Yüksek Lisans Öğrencisi</p>
    <p class="cv-kicker">Saha ve Altyapı &nbsp;•&nbsp; Yapısal Analiz &nbsp;•&nbsp; Ulaştırma ve Veri Analizi</p>
    <div class="cv-contact">{contact_html}</div>
  </div>
  <img class="cv-photo" src="{image_uri}" alt="Berke Ediz">
</header>
<main class="cv-body">{body_html}</main>
</body>
</html>"""

    output.parent.mkdir(parents=True, exist_ok=True)
    HTML(string=html, base_url=str(source.parent.resolve())).write_pdf(str(output))
    if not output.is_file() or output.stat().st_size < 5000:
        raise RuntimeError("CV PDF was not generated correctly")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=Path("cv.qmd"))
    parser.add_argument("--image", type=Path, default=Path("assets/profil-20261210.webp"))
    parser.add_argument("--output", type=Path, default=Path("_site/assets/berke-ediz-cv-2026-public.pdf"))
    args = parser.parse_args()
    build(args.source, args.image, args.output)
    print(f"Created {args.output}")
