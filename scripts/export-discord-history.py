"""Read messages from the original Ubuntu SQLite archive. Stream a checked NDJSON snapshot."""
import argparse
from datetime import datetime, timezone
import gzip
import hashlib
import json
import re
from pathlib import Path
import sqlite3
import sys


def verified_replies(directory, db):
    """Only the visible text paired with one successful Discord send receipt."""
    known = {row[0] for row in db.execute("SELECT message_id FROM messages WHERE message_id IS NOT NULL")}
    found = {}
    names = {"mcp__plugin_discord_discord__reply", "mcp__plugin_discord-clungus_discord-clungus__reply", "mcp__discord__reply"}
    for path in sorted(Path(directory).glob("*.jsonl")):
        if not re.fullmatch(r"[0-9a-f-]{36}", path.stem):
            continue
        pending = {}
        with path.open(encoding="utf-8") as log:
            for line in log:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                message = event.get("message")
                if not isinstance(message, dict) or not isinstance(message.get("content"), list):
                    continue
                for block in message["content"]:
                    if not isinstance(block, dict):
                        continue
                    if event.get("type") == "assistant" and block.get("type") == "tool_use" and block.get("name") in names:
                        args = block.get("input")
                        if isinstance(args, dict) and isinstance(args.get("text"), str) and isinstance(args.get("chat_id"), str):
                            pending[block.get("id")] = (args["chat_id"], args["text"])
                    elif event.get("type") == "user" and block.get("type") == "tool_result" and not block.get("is_error"):
                        call = block.get("tool_use_id")
                        original = pending.pop(call, None)
                        body = block.get("content")
                        if not original or not isinstance(body, list) or len(body) != 1 or not isinstance(body[0], dict):
                            continue
                        receipt = re.fullmatch(r"sent \(id: (\d{15,22})\)", str(body[0].get("text","")).strip())
                        channel, text = original
                        if not receipt or not re.fullmatch(r"\d{15,22}", channel) or not text.strip():
                            continue
                        mid = receipt[1]
                        if mid in known or mid in found:
                            continue
                        # Ignore credential-shaped tool inputs even when an old call reported a send.
                        if re.search(r"-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|gh[pousr]_|xox[baprs]-)[A-Za-z0-9_-]{20,}", text):
                            continue
                        date = datetime.fromtimestamp(((int(mid) >> 22) + 1420070400000)/1000, timezone.utc)
                        found[mid] = [mid, channel, "The Second Clungus", date.isoformat(), text,
                                      "ubuntu/claude:discord-reply/"+path.stem+"/"+str(call)]
    # The importer assigns stable reference sequences by receipt message ID.
    return [[1000000000+i, *found[mid]] for i, mid in enumerate(sorted(found, key=int))]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", default="/mnt/data/data/discord-history.db")
    parser.add_argument("--gzip", action="store_true")
    parser.add_argument("--replies-dir", help="Original main bot project only, e.g. ~/.claude/projects/-mnt-data")
    args = parser.parse_args()
    db = sqlite3.connect(Path(args.source).resolve().as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    extras = verified_replies(args.replies_dir, db) if args.replies_dir else []
    count = db.execute("SELECT count(*) FROM messages").fetchone()[0] + len(extras)
    out = gzip.GzipFile(fileobj=sys.stdout.buffer, mode="wb", mtime=0) if args.gzip else sys.stdout.buffer

    def write(record):
        line = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        out.write(line)
        return line

    write({"format":"clungus-discord-archive-v1","source":"ubuntu/discord-history.db:messages","rows":count})
    digest = hashlib.sha256()
    for record in db.execute("SELECT id,message_id,channel_id,author,ts,content FROM messages ORDER BY id"):
        digest.update(write(record))
    for record in extras:
        digest.update(write(record))
    write({"rows":count,"sha256":digest.hexdigest()})
    db.close()
    if args.gzip:
        out.close()
    else:
        out.flush()


if __name__ == "__main__":
    main()
