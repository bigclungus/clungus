# Ember Lab relay

Ember desktop uses [Ember Lab](https://apps.clung.us/ember-lab/) by default. The IDE builds locally. A [USB host](../../ember-lab/README.md) calls out to this service over HTTPS, owns the Tang Nano 20K reservation queue and enforces a lease for each operation. The relay has no inbound route to the USB host and never stores bitstreams, console data or user tokens on disk.

## Operator setup

1. Register a **public** client at `https://auth.jxh.io` with authorization code, PKCE S256, scopes `openid profile` and the exact redirect URI `https://apps.clung.us/ember-lab/callback`. Require access to this client through the board users group. Everyone granted access can read the UART and queue for programming. Do not put a client secret in the IDE or on this service.
2. On the app VM, create `/var/lib/clungus/apps/data/ember-lab` with mode 0700. Put just the public client ID on one line in `client-id` in that directory.
3. Run `bash infra/apps/ember-lab/publish.sh` from the Clungus checkout. It stages the locked runtime, runs the protocol tests, fetches the issuer's public signing keys over TLS, then publishes a clean snapshot. The app runs in a private network and reads the client ID and signing keys only at startup. Run this command again after a key rotation or client change. Missing configuration disables sign-in. Sessions are held in memory, so publish while the board is idle.
4. Start the bridge and pin the **public fingerprint** as described in [USB host setup](../../ember-lab/README.md). Pinning is live. A changed fingerprint disconnects the previous host and cancels in-flight jobs. Leave the private host key on the USB machine.
5. Check the public status page. It reports host connectivity and whether sign-in is configured. `GET /healthz` only checks the relay. Unauthenticated `GET /state` and `POST /bridge/poll` must both return 401.

## Protocol

The IDE creates a verifier and state. The relay records a challenge and generates a nonce. The desktop checks the provider URL and opens it in the default browser. After the callback, the desktop presents the verifier, redeems the one-time code directly at the provider, and presents the ID token. The relay validates the issuer, signature, client, timestamps and nonce before granting a memory-only session capped at one hour or token expiry, whichever comes first. The callback uses no cookies or browser storage. API requests with a browser Origin are denied.

The bridge long polls with its own machine credential. The relay forwards only known board operations, limits message sizes and queue occupancy, and never reissues a request after dispatch. A dropped reply during programming means the result is unknown. Check board state before retrying. Keep the relay single-instance and avoid logging request headers, query strings or bodies.

For local tests, run `pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts` and `node --test *.test.mjs` in this directory. The fixtures generate their own signing keys and simulate the USB host.
