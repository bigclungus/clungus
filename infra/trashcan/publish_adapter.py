"""Install one verified adapter in the local llama.cpp router and team RelayPool."""
import argparse
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import tempfile
import time
import urllib.request

CONFIG = Path("/etc/trashcan-ai/models.ini")
ADAPTERS = CONFIG.parent / "adapters"
BASE = "qwen4-35b-a3b"
STOCK_ID = "Qwen/Qwen4-35B-A3B"
EDITED_ID = "OpenUncensored/Qwen4-35B-A3B-Uncensored"
EDITED_PRESET = "qwen4-35b-a3b-openuncensored"
EDITED_DIR = Path("/opt/llama.cpp/models/openuncensored/81a0b3d826fcfb27cdc3a04ee91df94218a451d7")
EDITED_MODEL = EDITED_DIR / "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf"
EDITED_PROJECTOR = EDITED_DIR / "mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf"
LLAMA = "http://127.0.0.1:9931"
RELAY = "http://127.0.0.1:11458"


def api(url, method="GET", body=None, token=None, timeout=15):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.load(res)


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def install_file(source, dest, digest):
    if dest.exists():
        if sha(dest) != digest:
            raise ValueError("An existing version has a different digest")
        return
    fd, tmp = tempfile.mkstemp(dir=dest.parent)
    try:
        with os.fdopen(fd, "wb") as output, source.open("rb") as stream:
            shutil.copyfileobj(stream, output)
            os.fchown(output.fileno(), 0, grp.getgrnam("trashcan-ai").gr_gid)
            os.fchmod(output.fileno(), 0o640)
            output.flush()
            os.fsync(output.fileno())
        if sha(Path(tmp)) != digest:
            raise ValueError("Staged adapter checksum mismatch")
        with open(tmp, "rb") as stream:
            magic, version, tensors, _ = struct.unpack("<4sIQQ", stream.read(24))
        if magic != b"GGUF" or version != 3 or not tensors:
            raise ValueError("Invalid GGUF adapter header")
        os.replace(tmp, dest)
    finally:
        Path(tmp).unlink(missing_ok=True)


def add_preset(alias, dest, base_id):
    original = CONFIG.read_bytes()
    content = original.decode()
    sections = dict(re.findall(r"(?ms)^\[([^\]\n]+)\][^\S\n]*\n(.*?)(?=^\[|\Z)", content))
    source = {EDITED_ID: EDITED_PRESET, STOCK_ID: BASE}[base_id]
    base = sections[source].rstrip()

    def setting(section, name):
        matches = re.findall(r"(?m)^" + name + r"[ \t]*=[ \t]*([^\n]+)$", section)
        if len(matches) != 1:
            raise ValueError(f"Expected one {name} setting")
        return matches[0].strip()

    def check_base(section):
        if base_id == EDITED_ID and (setting(section, "model") != str(EDITED_MODEL)
                or setting(section, "mmproj") != str(EDITED_PROJECTOR)):
            raise ValueError("OpenUncensored preset does not reference its pinned model and projector")

    check_base(base)
    if alias not in sections:
        if re.search(r"(?m)^\s*lora(?:-scaled)?\s*=", base):
            raise ValueError("Base preset already includes an adapter")
        block = f"\n\n[{alias}]\n{base}\nlora = {dest}\n"
        props = CONFIG.stat()
        fd, tmp = tempfile.mkstemp(dir=CONFIG.parent)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(original.rstrip() + block.encode())
                os.fchown(f.fileno(), props.st_uid, props.st_gid)
                os.fchmod(f.fileno(), stat.S_IMODE(props.st_mode))
                f.flush()
                os.fsync(f.fileno())
            if CONFIG.read_bytes() != original:
                raise RuntimeError("Preset changed during publication. Retry.")
            os.replace(tmp, CONFIG)
        finally:
            Path(tmp).unlink(missing_ok=True)
    else:
        existing = sections[alias]
        check_base(existing)
        if setting(existing, "model") != setting(base, "model") or setting(existing, "lora") != str(dest):
            raise ValueError("Versioned alias already belongs to a different base or adapter")
    # Additive preset discovery leaves unchanged running presets alone.
    models = api(LLAMA + "/models?reload=1")["data"]
    presets = {m["id"]:m["status"]["args"] for m in models}
    args = presets[alias]
    def arg(args, flag):
        return args[args.index(flag) + 1]
    if arg(args,"--lora") != str(dest) or arg(args,"--model") != setting(base, "model"):
        raise ValueError("Loaded preset differs from requested adapter or base")
    if base_id == EDITED_ID and arg(args,"--mmproj") != str(EDITED_PROJECTOR):
        raise ValueError("Loaded projector does not match the edited base")
    return arg(args,"--ctx-size"), arg(args,"--parallel")


def advertise(alias):
    token = Path("/home/jhead/.relaypool/admin.token").read_text().strip()
    url = RELAY + "/admin/config"
    cfg = api(url, token=token)
    resources = [r for r in cfg["resources"] if r["base_url"].rstrip("/") == LLAMA + "/v1"]
    if len(resources) != 1:
        raise RuntimeError("Expected one Trashcan backend in RelayPool")
    r = resources[0]
    selected = r.get("models") or [r["model"]]
    if alias not in selected:
        r["models"] = [*selected, alias]
        api(url, "PUT", cfg, token=token)
    for _ in range(30):
        if alias in [m["id"] for m in api(RELAY + "/v1/models")["data"]]:
            return
        time.sleep(1)
    raise RuntimeError("Relay catalog refresh pending")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("version")
    parser.add_argument("digest")
    parser.add_argument("source", type=Path)
    parser.add_argument("--base", choices=[STOCK_ID, EDITED_ID], default=STOCK_ID)
    a = parser.parse_args()
    if not re.fullmatch(r"v[1-9][0-9]*", a.version) or not re.fullmatch(r"[0-9a-f]{64}", a.digest):
        raise ValueError("Invalid version or SHA-256")
    alias = "clungus-a3b-" + a.version
    if a.version == "v5" and a.base != EDITED_ID:
        raise ValueError("v5 requires the explicit OpenUncensored base")
    if a.version in {"v1", "v2", "v3", "v4"} and a.base != STOCK_ID:
        raise ValueError("Versions v1 through v4 use stock Qwen4")
    ADAPTERS.mkdir(mode=0o750, exist_ok=True)
    with (ADAPTERS / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        dest = ADAPTERS / (alias + ".gguf")
        install_file(a.source, dest, a.digest)
        ctx, slots = add_preset(alias, dest, a.base)
        # A normal queued request lets the router finish in-flight work before switching.
        result = api(LLAMA+"/v1/chat/completions", "POST", {
            "model":alias, "messages":[{"role":"user","content":"Say hello."}],
            "max_tokens":16, "reasoning_effort":"none", "temperature":0,
        }, timeout=300)
        if result.get("model") != alias or not result["choices"][0]["message"]["content"].strip():
            raise RuntimeError("Tuned model did not produce a test completion")
        advertise(alias)
        print(json.dumps({"model":alias,"sha256":a.digest,"base":a.base,"context":int(ctx),"slots":int(slots)}))


if __name__ == "__main__":
    main()
