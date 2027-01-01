# Ember Lab relay

Ember desktop uses [Ember Lab](https://apps.clung.us/ember-lab/) by default. The IDE builds locally. A [USB host](../../ember-lab/README.md) calls out to this service over HTTPS, owns the Tang Nano 20K reservation queue and enforces a lease for each operation. The relay has no inbound route to the USB host and never stores bitstreams, console data or user tokens on disk.

## Operator setup

1. Register a **public** client at `https://auth.jxh.io` with authorization code, PKCE S256, scopes `openid profile` and the exact redirect URI `https://apps.clung.us/ember-lab/callback`. Require access to this client through the board users group. Everyone granted access can use hosted Chat, read the UART and queue for programming. Do not put a client secret in the IDE or on this service.
2. On the app VM, create `/var/lib/clungus/apps/data/ember-lab` with mode 0700. Put just the public client ID on one line in `client-id` in that directory.
3. Run `bash infra/apps/ember-lab/publish.sh` from the Clungus checkout. It stages the locked runtime, runs the protocol tests, fetches the issuer's public signing keys over TLS, then publishes a clean snapshot. The app runs in a private network and reads the client ID and signing keys only at startup. Run this command again after a key rotation or client change. Missing configuration disables sign-in. Sessions are held in memory, so publish while the board is idle.
4. Start the bridge and pin the **public fingerprint** as described in [USB host setup](../../ember-lab/README.md). Pinning is live. A changed fingerprint disconnects the previous host and cancels in-flight jobs. Leave the private host key on the USB machine.
5. Check the public status page. It reports host connectivity and whether sign-in is configured. `GET /healthz` only checks the relay. Unauthenticated `GET /state` and `POST /bridge/poll` must both return 401.

## Protocol

The IDE creates a verifier and state. The relay records a challenge and generates a nonce. The desktop checks the provider URL and opens it in the default browser. After the callback, the desktop presents the verifier, redeems the one-time code directly at the provider, and presents the ID token. The relay validates the issuer, signature, client, timestamps and nonce before granting a memory-only application session shared by Chat and Lab. The ID token must be valid at sign-in. The application session expires 24 hours later, with no sliding extension. Signing out or reaching expiry invalidates both features and terminates active chat streams. Board leases expire independently. The callback uses no cookies or browser storage. API requests with a browser Origin are denied.

Hosted desktop chat uses only `GET /relay/models`, `POST /relay/responses` and `POST /relay/chat/completions`. The relay checks the same session before contacting the worker on `chat.sock` in the private Lab data directory. It constructs new headers with a stable subject digest, leaving the client bearer behind. The worker enforces its existing model, tool, request size, rate and operator controls. Its separate browser socket still requires a dashboard grant. Neither the Lab app nor the IDE receives the RelayPool key.

Deploy the matching worker from `packages/runtime/src/ember-chat.ts` with the Lab data directory present before enabling Chat. Check that the socket exists there and that unauthenticated `GET /relay/models` returns 401. A missing worker should leave board operations available.

The bridge long polls with its own machine credential. The relay forwards only known board operations, limits message sizes and queue occupancy, and never reissues a request after dispatch. A dropped reply during programming means the result is unknown. Check board state before retrying. Keep the relay single-instance and avoid logging request headers, query strings or bodies.

For local tests, run `pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts` and `node --test *.test.mjs` in this directory. The fixtures generate their own signing keys and simulate the USB host.

### HDMI transport

The [optional HDMI sender](../../ember-lab/README.md#optional-hdmi-sender) uses an independent video-only fingerprint in `video.sha256`. It polls `GET /video/demand` when idle and sends small batches of JPEGs to `POST /video/frames` over HTTPS. The capture host initiates every connection. Its credential cannot read the feed, sign in, or operate the FPGA. The USB bridge and UART never carry live video.

Signed-in desktop clients use `GET /preview.mjpg` for a multipart MJPEG stream at up to 30 fps. A viewer does not need a reservation. Each viewer shares the same feed. The relay drops frames for stalled connections and stops the stream at sign-out or expiry. Older clients use `GET /preview.jpg` for the latest frame, with the USB bridge as a fallback. The public status page shows whether the sender has contacted the relay recently. It never includes images.

To check capture without displaying any images, run the following on the relay VM.

```sh
cd /var/lib/clungus/apps/data/ember-lab
touch video-check
sleep 17
test video-result.json -nt video-check && cat video-result.json
```

The marker requests video for 15 seconds. The relay saves only timing and aggregate counts. Divide `1000 * (published - 1)` by `last_frame_ms - first_frame_ms` to measure the relay output rate. A missing new result means the sender hasn't successfully polled or uploaded. A fresh result with zero frames indicates a capture or upload problem.
