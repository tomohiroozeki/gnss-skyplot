"""Stage the audited GNSS Skyplot Pages files and one validated NAV snapshot."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import urllib.request
from uuid import uuid4

from .nav_snapshot import (
    BkgDownloadUnavailable, clock, download, is_newer, public_bytes, snapshot,
)

PUBLIC_JSON = "https://tomohiroozeki.github.io/gnss-skyplot/latest.json"
STATIC = (
    ".nojekyll", "LICENSE-RTKLIB-b34.txt", "NOTICE.md", "NOTICE.txt",
    "app.mjs", "core.mjs", "egm96_15.gtx", "geoid.mjs", "health.mjs",
    "index.html", "land.json", "metadata.json", "navigation.mjs",
    "sample-mask.csv", "status.css", "style.css",
)


def published_snapshot():
    url = f"{PUBLIC_JSON}?check={uuid4().hex}"
    request = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    with urllib.request.urlopen(request, timeout=20) as response:
        if response.status != 200 or response.url != url:
            raise ValueError("unexpected response for current Pages snapshot")
        data = response.read(1000000)
    if len(data) >= 1000000:
        raise ValueError("current Pages snapshot exceeds the export limit")
    return data


def stage(source, destination, published, new=None):
    current = json.loads(published)
    public_bytes(current)
    if new is None:
        data = published
        selected = current
        print("Publishing static changes with the current public NAV")
    else:
        data = public_bytes(new)
        if not is_newer(new, current):
            print("BKG generation already deployed")
            return None
        selected = new

    for name in STATIC:
        path = source / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"missing or invalid Pages asset: {name}")
    destination.mkdir()
    for name in STATIC:
        shutil.copyfile(source / name, destination / name)
    (destination / "latest.json").write_bytes(data)
    print(f"Staged NAV generation {selected['updated']} with {len(selected['satellites'])} PRNs")
    return hashlib.sha256(data).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    parser.add_argument("--static-only", action="store_true")
    args = parser.parse_args()
    published = published_snapshot()
    new = None
    if not args.static_only:
        try:
            data = download()
        except BkgDownloadUnavailable as exc:
            print(f"::notice::BKG NAV unavailable ({exc}); skipping publication", flush=True)
            return
        new = snapshot(data, clock())
    digest = stage(args.source, args.out, published, new)
    if digest:
        with args.github_output.open("a", encoding="utf-8") as output:
            output.write(f"sha256={digest}\n")


if __name__ == "__main__":
    main()
