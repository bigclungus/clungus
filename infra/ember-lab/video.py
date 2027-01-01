#!/usr/bin/env python3
"""Send the local Tang Nano MJPEG feed to Ember Lab while someone is watching."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import signal
import ssl
import stat
import struct
import tempfile
import threading
import time


MAX_FRAME = 2 * 1024 * 1024
MAX_BATCH = 3 * 1024 * 1024
WORKERS = 3
NETWORK_ERRORS = (OSError, http.client.HTTPException, ValueError)


def video_key(path):
    if path is None:
        return secrets.token_hex(32)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        info = os.fstat(f.fileno())
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_uid != os.geteuid()):
            raise ValueError("Video key must be owned by the service account with mode 0600")
        raw = f.read(67)
    if not re.fullmatch(rb"[a-fA-F0-9]{64}(?:\r?\n)?", raw):
        raise ValueError("Expected a 64-digit hex video key")
    return raw.strip().decode("ascii")


def publish(path, text):
    if path:
        with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as out:
            out.write(text + "\n")
        try:
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)


def frames(stream):
    # read1 returns as soon as bytes arrive. read(65536) can wait several
    # frames on a quiet screen. Respect per-part lengths when available.
    buf = bytearray()
    while block := stream.read1(65536):
        buf.extend(block)
        while True:
            start = buf.find(b"\xff\xd8")
            if start > 8192 or (start < 0 and len(buf) > 8192):
                raise ValueError("Invalid MJPEG header")
            if start < 0:
                break
            length = re.search(rb"(?im)^content-length:[ \t]*([0-9]+)[ \t]*\r?$", buf[:start])
            if length:
                size = int(length[1])
            else:
                end = buf.find(b"\xff\xd9", start + 2)
                if end == -1:
                    if len(buf) - start > MAX_FRAME:
                        raise ValueError("Oversize JPEG")
                    break
                size = end + 2 - start
            if not 4 <= size <= MAX_FRAME:
                raise ValueError("Invalid JPEG length")
            if len(buf) < start + size:
                break
            if buf[start + size - 2:start + size] != b"\xff\xd9":
                raise ValueError("Truncated JPEG")
            yield bytes(buf[start:start + size])
            del buf[:start + size]


def batches(stream):
    data = bytearray()
    count = 0
    for frame in frames(stream):
        if len(data) + 4 + len(frame) > MAX_BATCH:
            yield sequence, count, bytes(data)
            data.clear()
            count = 0
        if not count:
            sequence = time.time_ns() // 1000
        data.extend(struct.pack(">I", len(frame)))
        data.extend(frame)
        count += 1
        if count == 3:
            yield sequence, count, bytes(data)
            data.clear()
            count = 0


class Relay:
    """Keep one HTTPS connection per worker. Never forward capture headers."""

    def __init__(self, key):
        self.auth = {"Authorization": "Bearer " + key}
        self.context = ssl.create_default_context()
        self.local = threading.local()

    def request(self, sequence=None, data=None):
        conn = getattr(self.local, "conn", None)
        if conn is None:
            conn = http.client.HTTPSConnection("apps.clung.us", timeout=3, context=self.context)
            self.local.conn = conn
        try:
            if data is None:
                conn.request("GET", "/ember-lab/video/demand", headers=self.auth)
            else:
                headers = dict(self.auth, **{"Content-Type": "application/octet-stream",
                                            "X-Ember-Sequence": str(sequence)})
                conn.request("POST", "/ember-lab/video/frames", body=data, headers=headers)
            with conn.getresponse() as reply:
                if reply.status == 401:
                    raise PermissionError("Waiting for video pairing")
                if reply.status != (200 if data is None else 204):
                    raise OSError("Video request rejected")
                body = reply.read(1025)
                if len(body) > 1024:
                    raise ValueError("Oversize video reply")
                if data is not None:
                    return reply.getheader("X-Ember-Active") == "1"
                result = json.loads(body)
                return isinstance(result, dict) and result.get("active") is True
        except Exception:
            conn.close()
            self.local.conn = None
            raise


class Sender:
    def __init__(self, relay, stats_file):
        self.relay = relay
        self.stats_file = stats_file
        self.stats = dict(accepted=0, dropped=0, errors=0)
        self.report_at = 0

    def report(self, state):
        if self.stats_file and time.monotonic() >= self.report_at:
            publish(self.stats_file, json.dumps(dict(self.stats, state=state, at=time.time())))
            self.report_at = time.monotonic() + 1

    def stream(self, pool):
        pending = {}
        until = time.monotonic() + 2
        with closing(http.client.HTTPConnection("127.0.0.1", 8787, timeout=2)) as source:
            source.request("GET", "/stream.mjpg")
            with source.getresponse() as feed:
                if feed.status != 200:
                    raise OSError("Capture unavailable")
                for sequence, count, data in batches(feed):
                    for job in list(pending):
                        if not job.done():
                            continue
                        sent = pending.pop(job)
                        try:
                            active = job.result()
                        except PermissionError:
                            raise
                        except NETWORK_ERRORS:
                            self.stats["errors"] += 1
                            continue
                        self.stats["accepted"] += sent
                        if not active:
                            return
                        until = time.monotonic() + 2
                    if time.monotonic() >= until:
                        return
                    # Never let a slow upload build up a delay on the live feed.
                    if len(pending) == WORKERS:
                        self.stats["dropped"] += count
                    else:
                        pending[pool.submit(self.relay.request, sequence, data)] = count
                    self.report("streaming")

    def run(self):
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            while True:
                try:
                    if self.relay.request():
                        self.stream(pool)
                    self.report("idle")
                except PermissionError:
                    self.report("unpaired")
                except NETWORK_ERRORS:
                    self.stats["errors"] += 1
                    self.report("retrying")
                time.sleep(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--key-file", type=Path, help="private video key, otherwise pair temporarily")
    parser.add_argument("--fingerprint-file", type=Path, help="write the public video fingerprint")
    parser.add_argument("--stats-file", type=Path, help="write aggregate delivery counts as JSON")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        key = video_key(args.key_file)
        fingerprint = hashlib.sha256(key.encode("ascii")).hexdigest()
        publish(args.fingerprint_file, fingerprint)
        print(fingerprint, flush=True)
        Sender(Relay(key), args.stats_file).run()
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
