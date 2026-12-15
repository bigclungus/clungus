# Job Status

The Discord progress card shows the current job status and recent steps. BigClungus also has an optional Activity in the Discord App Launcher for reviewing the full tool and inference trace of jobs in the current channel or thread. On a job with a progress card, the Activity uses the same steer and stop controls as the card.

The UI and API are part of `clungus-gateway`. The app router reserves `/job-studio/` and forwards it to the gateway on loopback port 18781. Publish gateway changes through the normal runtime supervisor. When adding this route to an existing VM, install the matching app router from `infra/apps`. The public preview at `/job-studio/?preview=1` uses sample data.

## Enable in Discord

1. In the [BigClungus Developer Portal](https://discord.com/developers/applications/1485328075716689930/information), open **Activities → URL Mappings**. Map `/` to `apps.clung.us/job-studio/`.
2. Under **OAuth2 → Redirects**, add `https://127.0.0.1` if no redirect is configured. The Embedded App SDK handles returning to the Activity.
3. Enable **Activities**. Discord creates an Activity entry point in the App Launcher. An unpublished Activity can be tested by members of the app’s development team.
4. On the VM, use `sudoedit /etc/clungus/gateway.env` to set `DISCORD_ACTIVITY_CLIENT_SECRET` to the application’s OAuth2 client secret and `CLUNGUS_DISCORD_ACTIVITY_ENABLED=true`. Restart `clungus-gateway`. Keep the client secret on the VM and out of Discord messages and Git.
5. Launch BigClungus from the App Launcher in a Clungus channel or progress thread.

The backend verifies Discord identity and channel access for traces. The browser receives an in-memory studio session and uses Discord’s Embedded App SDK to authenticate the Activity. Shell commands in the trace show the same summarized actions as Discord job cards. Receipts add timing, output size, exit codes, and model token counts where available.

## Watch Clungcraft

The Activity can also show the Minecraft spectator camera with a toggleable mission overlay. It uses the same Discord app, gateway and URL mapping as Job Status. The camera and encoder run independently of viewers. People can watch together in the Activity while talking in Discord. This does not publish a Go Live video tile.

1. Run the spectator on the gateway host, with the camera feed bound to loopback. It must serve a live H.264 media playlist at `/live/index.m3u8`, relative numeric MPEG-TS segments and the Clungcraft overlay snapshot at `/state`. Keep the camera and bot control ports private.
2. In the gateway environment, keep the existing Activity setup and set the following values. Replace the example ID with an allowed channel or thread ID. Also include the channel (or its parent for threads) in `CLUNGUS_DISCORD_CHANNEL_IDS`. Leaving either watch variable empty keeps this feature off.

   ```sh
   CLUNGCRAFT_WATCH_URL=http://127.0.0.1:8766
   CLUNGCRAFT_WATCH_CHANNEL_IDS=123456789012345678
   ```

3. Build with `pnpm build` and restart the gateway with the updated distribution and environment. Launch BigClungus in an allowed Discord channel and choose **Watch Clungcraft**. An empty channel opens the camera directly. Use **Hide overlay** for a clear view. **Job status** returns to jobs where available.

The watch list accepts exact, comma-separated IDs. Threads do not inherit video access. Each viewer must have permission to see the channel and read its history, plus Connect in a voice channel. A voice channel with no recorded messages can open a read-only camera session. The gateway checks Discord access again at most 15 seconds after the previous check during playback. The public sample has no video access.

The player uses hls.js with MediaSource and H.264 support. Every video and telemetry request uses the in-memory Job Studio session in the authorization header. Video pauses when the Activity is hidden. Reopening resumes at the live edge. If the feed drops, the player reconnects automatically. If Discord refuses to renew the session, reopen the Activity. The HUD samples mission status twice per second and follows the estimated playback delay. The gateway omits raw commands, errors and player identity fields from telemetry. Every allowed viewer can see footage, goals and action labels, which may include Minecraft coordinates.

Run `pnpm build` and `node --test packages/runtime/test/clungcraft-watch.test.mjs` to verify gateway authorization, disabled and denied access, expiration, playlist restrictions and telemetry filtering with local fixtures.
