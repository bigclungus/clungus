# Clungus Dashboard

The dashboard shows system services, the Discord queue, inference routes, operator holds, jobs across Discord rooms, and the dream schedule and observations. Job traces retain the existing step filters, timing breakdown, token counts, exit codes, and older receipts. The operator can steer or stop a job and pause or resume future dream runs. Discord job cards continue to show status and offer the same in-channel controls.

The public app router still reserves `/job-studio/`. It serves a landing page and a sample dashboard at `/job-studio/?preview=1`. Live data and controls are available through Tailscale Serve at `/dashboard/`.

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
