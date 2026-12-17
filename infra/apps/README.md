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

### Homepage app index

The homepage lists published apps and its own pages from generated data, not hand-edited HTML. `node infra/apps/app-index.mjs --write` reads the active route for every app under `/var/lib/clungus/apps/routes`, optional `app-index.json` (`{"title", "description"}`) in the active release, and the homepage release's `pages.json` subpage list. It writes `/var/lib/clungus/apps/data/clungus/index.json`, which the homepage server reads from its `DATA_DIR` and renders. Pages in `pages.json` whose directory has no `index.html` are omitted. Apps without metadata fall back to `infra/apps/app-index-registry.json` and then to their name.

`infra/apps/install-app-index.sh` installs and enables the `clungus-app-index.path` user unit, which runs the generator whenever `/var/lib/clungus/apps/routes` changes. The repo copy of `clungus-app` also calls the generator after publish, rollback and remove; that hook takes effect on the next operator install. Until then the installed `clungus-app` relies on the path unit, which sees the same route writes.

| Command | Effect |
| --- | --- |
| `clungus-app publish NAME DIR` | Snapshot the directory, start a candidate, health-check it, then switch the public route. |
| `clungus-app status NAME` | Show current and previous release IDs and service status. |
| `clungus-app rollback NAME` | Start and health-check the previous code before switching back. Data stays current. |
| `clungus-app remove NAME` | Unpublish the route and stop the current service. App data and release snapshots stay on disk. |

## Operating the VM

Flatcar provisioning runs `infra/apps/install-apps.sh` as root. To update the platform on a running guest, copy that script, `router.mjs`, `clungus-app`, and `install-pocket-id.sh` from the same revision to one directory and run the installer there. The router listens on loopback port 18780. App snapshots, route pointers and data live under `/var/lib/clungus/apps`. User systemd units live in the Clungus home on the same work volume.

For a fresh work volume, provision a dedicated Cloudflare Tunnel for `apps.clung.us`, point its DNS route at that tunnel, install a verified Linux `cloudflared` binary at `/var/lib/clungus/platform/apps/cloudflared`, and place the tunnel's JSON credential at `/var/lib/clungus/private/apps-tunnel/credentials.json` (root-owned, directory mode 0700, file mode 0600). Run the installer to start the connector. A replacement VM using the same work volume reuses the tunnel and enabled apps. Inspect `clungus-app-router.service` and `clungus-app-tunnel.service` for routing or connector failures.

## Pocket ID

Pocket ID runs under `clungus-pocket-id.service` at `https://id.clung.us`. The installer pins the upstream binary and checks its SHA-256 digest. The Cloudflare tunnel uses a Unix socket accessible to the Pocket ID service and tunnel group. The SQLite data lives in `/var/lib/clungus/pocket-id`. Back it up together with `/var/lib/clungus/private/pocket-id/encryption-key` to restore users and signing keys.

For initial enrollment, protect `id.clung.us` with an owner-only Cloudflare Access application. Put `TEAM` and `AUDIENCE` for that application in the root-owned `pocket-id-bootstrap.env` under `/var/lib/clungus/private/apps-tunnel/`. The tunnel then requires a valid Access token for that audience. After the first admin has registered a passkey, verify setup has closed before replacing the bootstrap gate with the normal Pocket ID sign-in. If the host is rebuilt with the same work volume, the installer reads the existing key and retained Pocket ID state.
