#!/usr/bin/env python3
"""Check the site before it goes live.

    python3 scripts/check_site.py            list every problem; fail only on rule breaks
    python3 scripts/check_site.py --strict   also fail while the site is unfinished (the deploy runs this)

Rule breaks always fail:
  - a blocked term anywhere in site/. The terms come from the environment variable
    SITE_BLOCKED_TERMS, which the deploy fills from a repository secret of the same name:
    comma-separated terms, optionally after "until=YYYY-MM-DD;" to switch the check off
    after that date. The script never prints a term, because the deploy logs are public;
  - "LEGO" in a page title, a heading, a social-card title, or a file or folder name;
  - a build file in site/, one that gives Neil's build away: a model source (.io, .ldr, .mpd,
    .lxf, .lxfml), step-by-step instructions exported from BrickLink Studio (a PDF whose creator
    is sharpPDF), or a 3D model (.glb, .gltf) with more than one node or with names, rather than
    the shell that scripts/glb_to_shell.py makes. The model and the instructions are sold on
    Rebrickable, so no free copy may exist;
  - the contact address written whole in a file of site/, where bots collect addresses.
    config.js keeps it in two halves (contactUser, contactDomain) that contact.js joins.
Unfinished, fails with --strict:
  - TBC markers (data-tbc) left in a page;
  - files a page links to that the site lacks, such as the videos;
  - the waitlist endpoint, the contact address or the Umami website ID missing from
    assets/js/config.js;
  - a build file anywhere else in the repository (git ls-files). A public repository can't hold
    one, so the site goes live from a fresh repository without hardware/ (README, "Before the
    launch"), and this check keeps this one from deploying.
Warnings never fail:
  - a page whose first "LEGO" lacks the (R) sign.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
SITE_URL = "https://neil-robot.github.io/"
TEXT_SUFFIXES = {".html", ".css", ".js", ".txt", ".xml", ".svg", ".json", ".md", ".webmanifest"}

LINK = re.compile(r"""\b(?:src|href|poster|data-model)\s*=\s*["']([^"']+)["']""", re.I)
CSS_URL = re.compile(r"""url\(\s*["']?([^"')]+)["']?\s*\)""", re.I)
OG_IMAGE = re.compile(r"""<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']""", re.I)
NAMED = re.compile(
    r"<title[^>]*>(.*?)</title>"
    r"|<h[1-3][^>]*>(.*?)</h[1-3]>"
    r"""|<meta[^>]+(?:property|name)=["'](?:og:title|og:site_name|twitter:title)["'][^>]+content=["']([^"']*)["']""",
    re.I | re.S,
)
MODEL_SOURCES = {".io", ".ldr", ".mpd", ".lxf", ".lxfml"}
STUDIO_PDF = b"/Creator (sharpPDF)"  # BrickLink Studio's instruction exporter
TBC =re.compile(r"""data-tbc\s*=\s*["']([^"']*)["']""", re.I)


class Report:
    def __init__(self) -> None:
        self.items: list[tuple[str, str, str]] = []

    def add(self, kind: str, where: str, what: str) -> None:
        self.items.append((kind, where, what))

    def count(self, kind: str) -> int:
        return sum(1 for k, _, _ in self.items if k == kind)


def line_of(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def rel(path: Path) -> str:
    return str(path.relative_to(ROOT))


def config_value(config: str, key: str) -> str:
    """A setting's value in config.js, or "" if it is empty or missing."""
    m = re.search(rf'{key}\s*:\s*"([^"]*)"', config)
    return m.group(1).strip() if m else ""


def blocked_terms(today: dt.date) -> tuple[re.Pattern[str] | None, str]:
    raw = os.environ.get("SITE_BLOCKED_TERMS", "").strip()
    if not raw:
        return None, "SITE_BLOCKED_TERMS is not set, so the blocked-terms check was skipped"
    until = None
    if raw.lower().startswith("until="):
        head, _, raw = raw.partition(";")
        until = dt.date.fromisoformat(head.split("=", 1)[1].strip())
    if until and today > until:
        return None, f"the blocked-terms check ended on {until}"
    terms = [t.strip() for t in raw.split(",") if t.strip()]
    if not terms:
        return None, "SITE_BLOCKED_TERMS lists no terms"
    pattern = "|".join(r"[\s-]+".join(map(re.escape, t.split())) for t in terms)
    return re.compile(rf"\b(?:{pattern})\b", re.I), ""


def local_target(page: Path, url: str) -> Path | None:
    """The file a link on `page` points to, or None if it isn't a file of this site."""
    if url.startswith(SITE_URL):
        url = "/" + url[len(SITE_URL):]
    parts = urlsplit(url)
    if parts.scheme or parts.netloc or url.startswith(("#", "mailto:", "tel:", "data:", "javascript:")):
        return None
    path = unquote(parts.path)
    if not path:
        return None
    target = (SITE / path.lstrip("/")) if path.startswith("/") else (page.parent / path)
    if path.endswith("/") or target.is_dir():
        target = target / "index.html"
    return target


def gives_build_away(path: Path) -> str | None:
    """Why a 3D model in site/ shows more than an outer shell, or None if it doesn't."""
    data = path.read_bytes()
    try:
        if data[:4] == b"glTF":
            length = int.from_bytes(data[12:16], "little")
            gltf = json.loads(data[20:20 + length])
        else:
            gltf = json.loads(data)
    except (ValueError, IndexError):
        return "it can't be read as glTF"
    nodes = gltf.get("nodes", [])
    if len(nodes) > 1 or len(gltf.get("meshes", [])) > 1:
        return f"it has {len(nodes)} nodes and {len(gltf.get('meshes', []))} meshes, which can list its parts"
    for kind in ("scenes", "nodes", "meshes", "materials", "accessors", "bufferViews"):
        for item in gltf.get(kind, []):
            if "name" in item or "extras" in item:
                return f"its {kind} carry names or extras"
    return None


def build_file(path: Path) -> str | None:
    """What makes a file one of the build files sold on Rebrickable, or None if it isn't one."""
    suffix = path.suffix.lower()
    if suffix in MODEL_SOURCES:
        return "a model source file"
    if suffix == ".pdf" and STUDIO_PDF in path.read_bytes():
        return "step-by-step instructions exported from BrickLink Studio"
    if suffix in {".glb", ".gltf"}:
        why = gives_build_away(path)
        return f"a 3D model that lists the parts ({why})" if why else None
    return None


def tracked_outside_site() -> list[Path]:
    """The repository's files outside site/, which a public repository would show."""
    try:
        out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True).stdout
        paths = [ROOT / name for name in out.decode().split("\0") if name]
    except (OSError, subprocess.CalledProcessError):
        paths = [p for p in ROOT.rglob("*") if p.relative_to(ROOT).parts[0] not in {".git", "raw"}]
    return sorted(p for p in paths if p.is_file() and SITE not in p.parents)


def check(today: dt.date) -> Report:
    report = Report()
    terms, note = blocked_terms(today)
    if note:
        report.add("warning", "SITE_BLOCKED_TERMS", note)
    config = (SITE / "assets/js/config.js").read_text(encoding="utf-8")
    user, domain = config_value(config, "contactUser"), config_value(config, "contactDomain")
    address = f"{user}@{domain}".lower() if user and domain else ""

    for path in tracked_outside_site():
        what = build_file(path)
        if what:
            report.add("unfinished", rel(path), f"{what}, sold on Rebrickable. A public repository can't hold it, "
                       "so the site goes live from a fresh repository without hardware/ (README, 'Before the launch')")

    for path in sorted(SITE.rglob("*")):
        if "lego" in path.name.lower():
            report.add("error", rel(path), 'a file or folder name contains "LEGO"')
        what = build_file(path) if path.is_file() else None
        if what:
            report.add("error", rel(path), f"{what}, which gives the build away: the model and the instructions "
                       "are sold on Rebrickable. Keep them in hardware/; the page serves only the shell from "
                       "scripts/glb_to_shell.py")
        if not path.is_file() or path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        text = path.read_text(encoding="utf-8")

        if terms:
            for m in terms.finditer(text):
                report.add("error", f"{rel(path)}:{line_of(text, m.start())}", "a blocked term (see SITE_BLOCKED_TERMS)")

        if address and address in text.lower():
            report.add("error", f"{rel(path)}:{line_of(text, text.lower().index(address))}", "the contact address "
                       "written whole, where bots collect it. config.js keeps it in two halves, which contact.js joins")

        if path.suffix == ".html":
            for m in NAMED.finditer(text):
                value = next(g for g in m.groups() if g is not None)
                if "lego" in value.lower():
                    report.add("error", f"{rel(path)}:{line_of(text, m.start())}", '"LEGO" in a title or heading')
            first = re.search(r"LEGO(?!®|&reg;)", text)
            any_lego = re.search(r"LEGO", text)
            if first and any_lego and first.start() == any_lego.start():
                report.add("warning", f"{rel(path)}:{line_of(text, first.start())}", 'the first "LEGO" on the page lacks the ® sign')
            for m in TBC.finditer(text):
                report.add("unfinished", f"{rel(path)}:{line_of(text, m.start())}", f"TBC marker ({m.group(1) or 'no task'})")
            links = [m for m in LINK.finditer(text)] + [m for m in OG_IMAGE.finditer(text)]
        elif path.suffix == ".css":
            links = list(CSS_URL.finditer(text))
        else:
            links = []

        seen: set[Path] = set()
        for m in links:
            target = local_target(path, m.group(1))
            if target is None or target in seen:
                continue
            seen.add(target)
            if not target.exists():
                report.add("unfinished", f"{rel(path)}:{line_of(text, m.start())}", f"missing file {rel(target)}")

    for key, why in (("waitlistEndpoint", "the waitlist sends nothing"), ("contactUser", "no contact address"),
                     ("contactDomain", "no contact address"),
                     ("umamiWebsiteId", "no analytics, though the privacy notice says that visits are counted")):
        if not config_value(config, key):
            report.add("unfinished", "site/assets/js/config.js", f"{key} is empty: {why}")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--strict", action="store_true", help="also fail while the site is unfinished")
    parser.add_argument("--today", type=dt.date.fromisoformat, default=dt.date.today(), help=argparse.SUPPRESS)
    args = parser.parse_args()

    report = check(args.today)
    order = {"error": 0, "unfinished": 1, "warning": 2}

    def key(item: tuple[str, str, str]) -> tuple[int, str, int]:
        file, _, line = item[1].partition(":")
        return order[item[0]], file, int(line) if line.isdigit() else 0

    for kind, where, what in sorted(report.items, key=key):
        print(f"{kind:<10} {where}  {what}")

    errors, unfinished, warnings = (report.count(k) for k in ("error", "unfinished", "warning"))
    print(f"\n{errors} errors, {unfinished} unfinished, {warnings} warnings.")
    if errors:
        return 1
    if args.strict and unfinished:
        print("Not ready to deploy: finish the items above (README.md, 'Before the launch').")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
