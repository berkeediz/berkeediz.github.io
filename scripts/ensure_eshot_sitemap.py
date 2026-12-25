from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import sys

ESHOT_URL = "https://berkeediz.github.io/eshot/"


def ensure_eshot_in_sitemap(sitemap_path: Path) -> bool:
    if not sitemap_path.is_file():
        return False
    raw = sitemap_path.read_text(encoding="utf-8")
    if ESHOT_URL in raw:
        return False
    closing = "</urlset>"
    idx = raw.rfind(closing)
    if idx < 0:
        raise ValueError(f"Malformed sitemap.xml (missing </urlset>): {sitemap_path}")
    lastmod = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    entry = (
        "  <url>\n"
        f"    <loc>{ESHOT_URL}</loc>\n"
        f"    <lastmod>{lastmod}</lastmod>\n"
        "  </url>\n"
    )
    updated = raw[:idx] + entry + raw[idx:]
    sitemap_path.write_text(updated, encoding="utf-8")
    return True


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("_site/sitemap.xml")
    changed = ensure_eshot_in_sitemap(target)
    if changed:
        print(f"Added {ESHOT_URL} to {target}")
