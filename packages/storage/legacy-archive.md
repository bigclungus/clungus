# Original Discord archive

The original SQLite archive holds message IDs, channel IDs, author display names, timestamps and text. The importer preserves these fields verbatim alongside a parsed PostgreSQL timestamp and the original SQLite row number. It keeps synthetic and missing identifiers. Historical references use `archive:<channel-id>` and that row number. Timestamps establish conversational order. The original process sometimes inserted older messages later.

## Take a snapshot

Run the exporter with Python on the old machine. It opens SQLite read-only and reads the `messages` table in one transaction. The optional transcript directory is the original main Clungus project. The exporter accepts only an identified Discord reply call paired with a successful single-message receipt. It drops sends already present by Discord ID, retains the input text and receipt ID, and derives the send time from the Discord snowflake. The stored locator identifies the session and call. Other session text, tool results, drafts, file attachments, credential-shaped supplemental text and unconfirmed multipart sends stay outside the export.

```bash
umask 077
python3 scripts/export-discord-history.py --gzip \
  --source /mnt/data/data/discord-history.db \
  --replies-dir /home/clungus/.claude/projects/-mnt-data > discord-history.ndjson.gz
```

Keep the snapshot in operator storage. The export includes a count and SHA-256 trailer. `inspect` verifies both without a database connection and prints counts. Replace the path below with the snapshot filename.

```bash
cd /opt/clungus/current
bin/node dist/packages/operator/src/legacy-archive.js inspect /path/to/discord-history.ndjson.gz
bin/node --env-file=/etc/clungus/local.env dist/packages/operator/src/legacy-archive.js import /path/to/discord-history.ndjson.gz
```

For an external database, provide the operator's `DATABASE_URL`. Import runs in one transaction. Re-importing the same snapshot adds zero rows. A conflicting SQLite row fails the import. Supplemental replies deduplicate by confirmed Discord message ID. The importer only writes archive tables. It creates no Discord messages, rooms, pending jobs or outbox entries.

## Give a room access

The SQLite archive does not identify a channel's guild or its historical permissions. Only explicit operator grants make it searchable. Supply a registered destination Discord room, the source channels it may recall and the reason. For example, an operator could record this decision in a private JSON file.

```json
[{
  "roomId": "discord:111111111111111111",
  "channelIds": ["222222222222222222"],
  "reason": "Verified the same group can read both rooms"
}]
```

Run `legacy-archive.js grant decisions.json` with the same database environment. `revoke decisions.json` reverses the mapping. An operator who has verified permission for the entire archive may set `channelIds` to `"all-present"`. This materializes grants to the channels present at that time and the `unattributed` bucket if present. Future channel IDs require a subsequent decision. Public threads can inherit their verified parent’s grants through the storage resolver.

An archive match supplies dated, attributed evidence. The group identified `The Second Clungus` as a former nickname of Clungus. Search, paging and prompt evidence credit those messages to `Clungus` and retain the original display name in `metadata.originalAuthorName`. Use `clungus_legacy_attributed.sender_name` for sender counts. The source snapshot and imported originals retain the names recorded at the time.

## Fill gaps from Discord

The operator CLI pages backward through one directly admitted guild channel up to its saved gateway enrollment boundary. On the guest, run it with the gateway and database environments.

```bash
cd /opt/clungus/current
bin/node --env-file=/etc/clungus/gateway.env --env-file=/etc/clungus/local.env dist/packages/operator/src/discord-history.js inspect 1485343472952148008
bin/node --env-file=/etc/clungus/gateway.env --env-file=/etc/clungus/local.env dist/packages/operator/src/discord-history.js import 1485343472952148008
```

`inspect` reports counts. `import` stores missing Discord IDs in the separate `clungus_discord_history` table under `archive:discord:<channel-id>`. Each page commits independently. Rerunning the same command after an interruption skips IDs present in either archive or the live room. The gateway handles messages above the enrollment boundary. The CLI reads Discord without posting, sending wake events or changing grants. Synthetic IDs retain their original identity.

The supplement preserves Discord's creation timestamp and text, including empty-text messages. Source metadata retains the original sender, message type, reply reference, attachment descriptions and visible rich content. The authenticated bot's user ID determines its canonical Clungus attribution. Attachment URLs describe the media as seen during import. The files themselves stay on Discord.
