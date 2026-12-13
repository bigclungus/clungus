# Publish an app

From a job shell, run `clungus-app publish NAME DIRECTORY`. The directory defaults to the current directory. Names start with a lowercase letter and may contain lowercase letters, digits and hyphens, up to 40 characters. Publishing makes the service public at `https://apps.clung.us/NAME/` and adds it to the public index.

Each project supplies a Bash file named `start`. For example, put these two files in a directory and run `clungus-app publish hello .`.

`start`

```bash
exec node server.mjs
```

`server.mjs`

```js
import http from 'node:http'

http.createServer((req, res) => {
  if (req.url === '/healthz') return res.writeHead(204).end()
  res.setHeader('Content-Type', 'text/plain')
  res.end('Hello from Clungus!')
}).listen(process.env.SOCKET_PATH)
```

The router strips the app prefix before forwarding HTTP requests. Use relative links or `BASE_PATH` for assets and redirects. Return a 2xx response at `/healthz` to accept traffic. Bundle dependencies in the project before publishing. App processes have a private network, read-only code and a writable per-app `DATA_DIR` shared across versions. All published apps share a browser origin. This platform serves HTTP request/response traffic.

The Clungus homepage lives in `infra/apps/clungus-site`. Publish it with `clungus-app publish clungus infra/apps/clungus-site`. Its daily haiku is read from persistent app data. Temporal's `haiku-daily` schedule generates and publishes one dated file in that directory per Pacific calendar day.

| Command | Effect |
| --- | --- |
| `clungus-app publish NAME DIR` | Snapshot the directory, start a candidate, health-check it, then switch the public route. |
| `clungus-app status NAME` | Show current and previous release IDs and service status. |
| `clungus-app rollback NAME` | Start and health-check the previous code before switching back. Data stays current. |
| `clungus-app remove NAME` | Unpublish the route and stop the current service. App data and release snapshots stay on disk. |

## Operating the VM

Flatcar provisioning runs `infra/apps/install-apps.sh` as root. To update the platform on a running guest, copy that script, `router.mjs` and `clungus-app` from the same revision to one directory and run the installer there. The router listens on loopback port 18780. App snapshots, route pointers and data live under `/var/lib/clungus/apps`. User systemd units live in the Clungus home on the same work volume.

For a fresh work volume, provision a dedicated Cloudflare Tunnel for `apps.clung.us`, point its DNS route at that tunnel, install a verified Linux `cloudflared` binary at `/var/lib/clungus/platform/apps/cloudflared`, and place the tunnel's JSON credential at `/var/lib/clungus/private/apps-tunnel/credentials.json` (root-owned, directory mode 0700, file mode 0600). Run the installer to start the connector. A replacement VM using the same work volume reuses the tunnel and enabled apps. Inspect `clungus-app-router.service` and `clungus-app-tunnel.service` for routing or connector failures.
