# Job Studio

Job Studio is the BigClungus Discord Activity. It lists jobs in the current Discord channel or progress thread and shows the live tool and inference trace. Open a step to inspect its receipt. On a job with a progress card, **Steer job** and **Stop** use the same controls as the card.

The UI and API are part of `clungus-gateway`. The app router reserves `/job-studio/` and forwards it to the gateway on loopback port 18781. Publish gateway changes through the normal runtime supervisor. When adding this route to an existing VM, install the matching app router from `infra/apps`. The public preview at `/job-studio/?preview=1` uses sample data.

## Enable in Discord

1. In the [BigClungus Developer Portal](https://discord.com/developers/applications/1485328075716689930/information), open **Activities → URL Mappings**. Map `/` to `apps.clung.us/job-studio/`.
2. Under **OAuth2 → Redirects**, add `https://127.0.0.1` if no redirect is configured. The Embedded App SDK handles returning to the Activity.
3. Enable **Activities**. Discord creates an Activity entry point in the App Launcher. An unpublished Activity can be tested by members of the app’s development team.
4. On the VM, use `sudoedit /etc/clungus/gateway.env` to set `DISCORD_ACTIVITY_CLIENT_SECRET` to the application’s OAuth2 client secret and `CLUNGUS_DISCORD_ACTIVITY_ENABLED=true`. Restart `clungus-gateway`. Keep the client secret on the VM and out of Discord messages and Git.
5. Launch BigClungus from a Clungus channel or progress thread. Running job cards pick up **Open studio** on their next update.

The backend verifies Discord identity and channel access for traces. The browser receives an in-memory studio session and uses Discord’s Embedded App SDK to authenticate the Activity. Shell commands in the trace show the same summarized actions as Discord job cards. Receipts add timing, output size, exit codes, and model token counts where available.
