---
title: Tailscale Private Access
summary: Run Paperclip with Tailscale-friendly bind presets and connect from other devices
---

Use this when you want to access Paperclip over Tailscale (or a private LAN/VPN) instead of only `localhost`.

## 1. Start Paperclip in private authenticated mode

```sh
pnpm dev --bind tailnet
```

Recommended behavior:

- `PAPERCLIP_DEPLOYMENT_MODE=authenticated`
- `PAPERCLIP_DEPLOYMENT_EXPOSURE=private`
- `PAPERCLIP_BIND=tailnet`

If you want the old broad private-network behavior instead, use:

```sh
pnpm dev --bind lan
```

Legacy aliases still map to `authenticated/private + bind=lan`:

pnpm dev --authenticated-private
pnpm dev --tailscale-auth
```

## 2. Find your reachable Tailscale address

From the machine running Paperclip:

```sh
tailscale ip -4
```

You can also use your Tailscale MagicDNS hostname (for example `my-macbook.tailnet.ts.net`).

## 3. Open Paperclip from another device

Use the Tailscale IP or MagicDNS host with the Paperclip port:

```txt
http://<tailscale-host-or-ip>:3100
```

Example:

```txt
http://my-macbook.tailnet.ts.net:3100
```

## 4. Allow custom private hostnames when needed

If you access Paperclip with a custom private hostname, add it to the allowlist:

```sh
npx paperclipai allowed-hostname my-macbook.tailnet.ts.net
```

## 5. Verify the server is reachable

From a remote Tailscale-connected device:

```sh
curl http://<tailscale-host-or-ip>:3100/api/health
```

Expected result:

```json
{"status":"ok"}
```

## Troubleshooting

- Login or redirect errors on a private hostname: add it with `paperclipai allowed-hostname`.
- App only works on `localhost`: make sure you started with `--bind lan` or `--bind tailnet` instead of plain `pnpm dev`.
- Can connect locally but not remotely: verify both devices are on the same Tailscale network and port `3100` is reachable.

## Keep Paperclip on loopback and publish it with Tailscale Serve

Tailscale Serve on a private tailnet is a supported way to publish Paperclip.
Tailscale Funnel, and any other exposure of Paperclip on the public internet,
is not.

Use this when the instance must keep listening on `127.0.0.1` (for example
because local agents, a WSL instance, or scripts reach it there) and you still
want to open it from your other tailnet devices. Tailscale Serve on the host
terminates HTTPS on the tailnet and proxies to the loopback port. No Paperclip
code change is needed: the existing hostname allowlist and `authenticated`
mode cover it.

### What Serve sends to Paperclip

- The TCP peer is `127.0.0.1` (Serve itself), so every proxied request looks
  local at the socket level.
- `Host` and `X-Forwarded-Host` carry the tailnet name, for example
  `pc.example-tailnet.ts.net:5113`.
- Serve adds `Tailscale-User-Login` for requests from user-owned devices and
  strips client-sent copies. Paperclip does not read this header; it is not
  used for authentication here. Tagged devices send no identity header.

### Do not expose a `local_trusted` instance

In `local_trusted` mode there is no login. Every request that passes the
private-hostname guard becomes the implicit `local-board` actor with instance
admin rights (`source: local_implicit`), and the board mutation guard skips its
Origin check for that actor. The private-hostname guard is the only thing that
stops a tailnet request:

- Without the tailnet hostname in `allowedHostnames`, a proxied request gets
  `403 This hostname is not allowed` (safe, but unusable).
- With the tailnet hostname in `allowedHostnames`, **any device on the tailnet
  that can reach the Serve port gets full board and instance-admin control**:
  it can create and delete companies, change agents and secrets, approve work
  and start runs, with no login and no audit identity.

So never add a `*.ts.net` name to `allowedHostnames` while the instance is in
`local_trusted` mode. (The `allowed-hostname` CLI note says the list is enforced
only in `authenticated/private`; the server also enforces it in `local_trusted`.
That check keeps an unauthenticated Serve proxy from becoming the board.
Serve on a private tailnet is supported once the instance is
`authenticated/private`, as below. Funnel and public-internet exposure are
not.)

### Safe mode: `authenticated` + `private`, bind stays `loopback`

`authenticated/private` with `bind=loopback` is a valid combination. Every
browser request then needs a Better Auth session, and the board mutation guard
requires a trusted Origin for session mutations.

1. Pick the tailnet name: `tailscale status --json` shows
   `Self.DNSName` (drop the trailing dot), for example
   `pc.example-tailnet.ts.net`.
2. Set the mode and allow the name (env or `config.json`; env wins).
   The block below is an env-file example, not a shell script. The
   angle-bracket value is a placeholder. Put these lines in the environment
   file the process reads at startup:

   ```dotenv
   PAPERCLIP_DEPLOYMENT_MODE=authenticated
   PAPERCLIP_DEPLOYMENT_EXPOSURE=private
   PAPERCLIP_BIND=loopback
   PAPERCLIP_ALLOWED_HOSTNAMES=pc.example-tailnet.ts.net
   BETTER_AUTH_SECRET=<long random secret, kept out of git>
   ```

   or, for a config-file instance:

   ```sh
   npx paperclipai allowed-hostname pc.example-tailnet.ts.net
   ```

   and set `server.deploymentMode=authenticated`, `server.exposure=private`,
   `server.bind=loopback` with `paperclipai configure --section server`.
   Leave `PAPERCLIP_PUBLIC_URL` and the auth base URL unset (`auto` mode), so
   `http://127.0.0.1:<port>` keeps working on the PC. In `auto` mode the
   allowlisted names become Better Auth trusted origins as `https://<name>`
   and `https://<name>:<port>`, which matches a Serve URL that uses the same
   port number as the listener.
3. Restart the instance. If it ran in `local_trusted` before, the startup log
   prints a one-time `/board-claim/<token>?code=<code>` URL: sign up or sign
   in at `http://127.0.0.1:<port>`, open that URL on the PC, and claim the
   board (see `doc/DEPLOYMENT-MODES.md`, section 7). A fresh install uses
   `paperclipai auth bootstrap-ceo` instead.
4. After the owner account exists, turn off open sign-up so other tailnet
   devices cannot create accounts. Add this line to the same env file from
   step 2 (or export it in the environment of the process you start). The
   value must be the string `true`:

   ```dotenv
   PAPERCLIP_AUTH_DISABLE_SIGN_UP=true
   ```

   For a config-file instance, set `auth.disableSignUp` to `true`. Paperclip
   reads this setting only when the process starts.
5. Restart the instance again. Stop the running Paperclip process and start
   it the same way as in step 3, so the new environment is the one the
   process starts with. The restart in step 3 ran before this setting, and
   that process still allows sign-up.
6. On the host, before Tailscale Serve, confirm that an anonymous sign-up is
   refused. This command talks to the loopback listener. Port `5113` is the
   listener in this example; use the port your instance actually listens on.
   Do not add an `Origin` header. Better Auth trusts the allowlisted tailnet
   hostname here, not `http://127.0.0.1:5113`, so a loopback `Origin` is
   rejected as an invalid origin even while sign-up is still open.

   ```sh
   curl -sS -i \
     -X POST "http://127.0.0.1:5113/api/auth/sign-up/email" \
     -H "Content-Type: application/json" \
     --data '{"name":"Anonymous","email":"anonymous-signup-check@example.com","password":"not-a-real-password-1"}'
   ```

   Expected result: HTTP status `400` and this JSON body (header lines above
   the body can differ):

   ```json
   {"message":"Email and password sign up is not enabled","code":"EMAIL_PASSWORD_SIGN_UP_DISABLED"}
   ```

   A status of `200` with a `user` object means sign-up is still open. Do not
   continue to Serve until this command returns `400` with code
   `EMAIL_PASSWORD_SIGN_UP_DISABLED`. For the second instance, run the same
   command against `http://127.0.0.1:5114` before its Serve command.
7. Agents and scripts that call the API keep working with their bearer keys;
   only the implicit no-login board goes away.

### Serve command (private tailnet)

Run `tailscale serve` on the host that runs Paperclip. That publishes the
instance on the private tailnet only. Do not run `tailscale funnel`, and do
not otherwise put Paperclip on the public internet. Use the same port on both
sides, once per instance:

```sh
tailscale serve --bg --https=5113 http://127.0.0.1:5113
```

A second instance on the same PC (for example one inside WSL that Windows
reaches at `127.0.0.1:5114` through WSL localhost forwarding) gets its own
port and needs its own `authenticated` setup:

```sh
tailscale serve --bg --https=5114 http://127.0.0.1:5114
```

Check that nothing is on the public internet:

```sh
tailscale serve status
tailscale funnel status
```

`funnel status` must not list these ports. `tailscale serve` on the private
tailnet is the supported publish path. `tailscale funnel` is not.

Open `https://pc.example-tailnet.ts.net:5113` from another tailnet device and
sign in.

### Roll back

```sh
tailscale serve --https=5113 off
```

Then remove the name from `PAPERCLIP_ALLOWED_HOSTNAMES` / `allowedHostnames`.
Switching the instance back to `local_trusted` is safe only after the Serve
mapping is off.
