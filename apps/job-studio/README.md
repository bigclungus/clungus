# Clungus Dashboard

The dashboard shows system services, the Discord queue, inference routes, operator holds, jobs across Discord rooms, the dream schedule and observations, and the durable memory files. Job traces retain the existing step filters, timing breakdown, token counts, exit codes, and older receipts. The operator can steer or stop a job and pause or resume future dream runs. The Memories tab lists the memory files and generated index, and can create, edit, rename or delete memory files with the same size limits, atomic writes and index updates used by dream maintenance. Because the gateway has no identity access, memory reads and writes run through the `ManageMemories` workflow and its `manageMemories` activity on the `clungus-jobs` worker. Discord job cards continue to show status and offer the same in-channel controls.

The public app router still reserves `/job-studio/`. It serves a landing page and a sample dashboard at `/job-studio/?preview=1`. The live dashboard can run at `https://dashboard.clung.us/` through Cloudflare Access. Tailscale Serve also provides private access at `/dashboard/`.

## Domain access

Create a Cloudflare Access self-hosted application for `dashboard.clung.us` and allow only the dashboard owner's email. Add a proxied CNAME for that hostname pointing to the existing Clungus apps tunnel. Save the following values in `/var/lib/clungus/private/apps-tunnel/dashboard-access.env` with mode `0600` and root ownership.

```dotenv
CLUNGUS_DASHBOARD_WEB_ORIGIN=https://dashboard.clung.us
CLUNGUS_DASHBOARD_ACCESS_TEAM=https://your-team.cloudflareaccess.com
CLUNGUS_DASHBOARD_ACCESS_AUDIENCE=your-application-audience-tag
CLUNGUS_DASHBOARD_ACCESS_EMAIL=operator@example.com
```

The Flatcar installer adds the hostname to the apps tunnel and loads these settings in the gateway. On an existing VM, install the updated tunnel configuration and restart the connector and gateway. The gateway verifies the signed Access token and owner email on each request, including static assets, and checks the request origin on writes. The dedicated hostname isolates this session from apps published under `apps.clung.us`.

## Private access

Set both variables in `/etc/clungus/dashboard.env`, readable by root only. Use the VM's Tailscale HTTPS origin without a path or trailing slash and the operator's exact Tailscale login name.

```dotenv
CLUNGUS_DASHBOARD_ORIGIN=https://clungus.example.ts.net
CLUNGUS_DASHBOARD_OWNER=operator@example.com
```

The gateway service creates `/run/clungus-dashboard` with mode `0700`. After the gateway starts with those settings, mount its Unix socket on Tailscale Serve. This adds the dashboard path alongside any existing mounts.

```bash
sudo /opt/clungus/tools/tailscale serve --bg --set-path=/dashboard unix:/run/clungus-dashboard/http.sock
```

Tailscale Serve supplies the authenticated login on the private Unix socket. The dashboard checks it on each request and requires its configured HTTPS origin for mutations. Keep the socket in its restricted runtime directory and expose it only through Serve. The Flatcar `clungus-dashboard-health.timer` writes a read-only snapshot of the dashboard's service statuses.

## Optional Clungcraft Discord Activity

The spectator is independent of the operator dashboard. Enable Activities in the Discord Developer Portal and map `/` to `apps.clung.us/job-studio/`. The reserved app router forwards this prefix to the existing gateway. Keep both the camera and the worker on loopback. Never add a public mapping for either service.

In the root-owned gateway environment, supply the Discord application's OAuth client secret as `DISCORD_ACTIVITY_CLIENT_SECRET`. Keep it out of the worker, camera and client bundles. Add the following values with the chosen private channel's exact ID and restart the gateway.

```dotenv
CLUNGUS_DISCORD_ACTIVITY_ENABLED=true
CLUNGCRAFT_WATCH_URL=http://127.0.0.1:8766
CLUNGCRAFT_WATCH_CHANNEL_IDS=YOUR_PRIVATE_CHANNEL_ID
```

The watch list accepts only exact channels already in `CLUNGUS_DISCORD_CHANNEL_IDS`. An empty list disables the Activity. Any guild member with View Channel and Read Message History in that room can watch, even outside the call. Voice channels also require Connect. Keep the room private as the video and goal or action text can reveal locations. Discord sessions expire after at most an hour and permissions are checked again every 15 seconds during playback. The viewer renews through Discord and stores credentials only in memory.

Run `pnpm build` before `pnpm test` so the versioned dashboard and spectator assets are present. Check the following after releasing.

- The public landing page and `?preview=1` keep their existing dashboard behavior. A request with `?frame_id=probe` returns the Clungcraft shell when enabled. Only that HTML allows embedding in Discord.
- Anonymous requests to `/job-studio/api/watch/state` and `/job-studio/api/watch/live/index.m3u8` return 401 when enabled and 404 when disabled. The gateway accepts a bearer session only for these resources and numeric MPEG-TS segments. It never accepts a spectator session as a dashboard login.
- Launch the Activity in the selected channel to check the video, overlay toggle and reconnection. Confirm another channel is denied. The dashboard and Discord job cards continue to work with the spectator disabled.

### Launching without a channel card

The bot receives interactions through the Discord Gateway. Keep the Developer Portal's Interactions Endpoint URL empty. The existing global `launch` entry point can use [Discord's app-managed handler](https://docs.discord.com/developers/activities/development-guides/user-actions#setting-up-an-entry-point-command). A successful request gets a single [Launch Activity callback (type 12)](https://docs.discord.com/developers/interactions/receiving-and-responding#interaction-callback-type). The gateway sends no follow-up. Denials are visible only to the requester. Sign-in and channel permission checks still gate every viewer.

1. Deploy the gateway with the watch configuration above and verify it is connected to Discord before changing the command. Run `pnpm build` and `node --test packages/discord/test/clungcraft-launch.test.mjs` to check the callback offline.
2. Using the app's authorized operator tooling, read `GET /applications/{application_id}/commands` on Discord API v10. Verify the existing global command has name `launch`, type `4` and the expected application ID. Record its ID and current handler. Stop if these checks fail.
3. If the handler is `2` (Discord-managed), send `PATCH /applications/{application_id}/commands/{command_id}` with only `{"handler":1}`. Verify the returned ID, type, name and handler. The gateway never registers or edits the entry point itself. Leave the other commands, contexts and Activity URL mapping unchanged.
4. From an approved room, open and reopen Clungcraft. Confirm the live feed returns without new channel cards. Check that an excluded room gets a private denial and dashboard access remains unchanged.

Before rolling back to a gateway without this listener, restore the original handler on the same command. Handler `2` restores Discord's automatic launch announcement. The launch setting controls announcements. A phone can still discard a background Activity and require a fresh launch.

### Reconnecting a viewer

If the camera stops, the player rebuilds its HLS buffer after a fatal load failure, a playlist sequence rollback, or 12 seconds without frame progress. A network-online event wakes a stalled viewer. Discord PiP keeps watching while the Activity document is hidden. Ordinary backgrounding suspends video and HUD requests after 750 ms and resumes them when the same document returns.

On a 401 the player drops the old session and requests a fresh Discord grant. Temporary network errors, credential expiry, throttling and gateway outages retry with delays capped at 30 seconds. A 403 or explicit Discord refusal stops playback and retries. A discarded mobile Activity still requires a fresh launch. No session credentials are persisted.

Run `node --test apps/job-studio/watch-session.test.mjs` for the offline lifecycle checks. To smoke-test locally, interrupt the encoder for 30 seconds and restart it at sequence zero. Confirm fresh frames in the same Activity, including PiP. Then simulate a 401 followed by a failed session request and restore network access. Confirm automatic playback recovery, then check that a 403 leaves the player disconnected even after an online event.
