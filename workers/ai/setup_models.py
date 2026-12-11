"""Fetch only the configured immutable artifacts, then atomically install them."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "models"
PINS = json.loads((Path(__file__).parent / "models.json").read_text())


def verified(path, expected):
    if not path.is_file():
        return False
    with path.open("rb") as handle:
        if expected.startswith("git:"):
            prefix = f"blob {path.stat().st_size}\0".encode()
            return hashlib.sha1(prefix + handle.read()).hexdigest() == expected[4:]
        return hashlib.file_digest(handle, "sha256").hexdigest() == expected


def download(item):
    name, pin = item
    base = f"https://huggingface.co/{pin['repo']}/resolve/{pin['revision']}"
    target = MODELS / name
    target.mkdir(parents=True, exist_ok=True)
    for filename, digest in pin["files"].items():
        path = target / filename
        if verified(path, digest):
            continue
        original = f"{base}/{filename}?download=true"
        source_url = pin.get("githubFiles", {}).get(filename, original)
        with tempfile.NamedTemporaryFile(dir=target, delete=False) as temporary:
            partial = Path(temporary.name)
            try:
                try:
                    source = urllib.request.urlopen(source_url, timeout=90)
                except (urllib.error.URLError, TimeoutError):
                    if source_url == original:
                        raise
                    source = urllib.request.urlopen(original, timeout=90)
                with source:
                    shutil.copyfileobj(source, temporary)
                temporary.close()
                if not verified(partial, digest):
                    raise ValueError(f"Checksum mismatch for {name}/{filename}")
                partial.replace(path)
            finally:
                partial.unlink(missing_ok=True)
        print(f"Verified {name}/{filename}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=("all", "tuned"), default="all",
                        help="Choose all pretrained models or only the ones used with the bundled tuned head.")
    profile = parser.parse_args().profile
    artifacts = PINS.items() if profile == "all" else ((name, PINS[name]) for name in ("plant", "elephant", "backbone"))
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(download, artifacts))
