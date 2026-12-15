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

To retire the old Discord launcher, turn off **Enable Activities** in the BigClungus Developer Portal. The dashboard and Discord job cards do not use the Activity mapping or Discord OAuth secret.
