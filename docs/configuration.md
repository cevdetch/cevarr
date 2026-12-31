# Configuration

## Environment variables

| Variable                 | Default     | Meaning                                                                                             |
| ------------------------ | ----------- | --------------------------------------------------------------------------------------------------- |
| `CEVARR_DATA_DIR`        | `./data`    | Directory holding the SQLite DB and config file.                                                    |
| `CEVARR_HOST`            | `127.0.0.1` | Host the server binds to.                                                                           |
| `CEVARR_PORT`            | `3000`      | Port the server listens on.                                                                         |
| `CEVARR_LOG_LEVEL`       | `info`      | `debug`, `info`, `warn`, or `error`. JSON lines to stdout.                                          |
| `CEVARR_MODULES`         | empty       | Modules to run, separated by commas. When set, it wins over `COMPOSE_PROFILES` and the config file. |
| `COMPOSE_PROFILES`       | unset       | Set by `compose.yaml`: the modules to run and the services beside Cevarr.                           |
| `CEVARR_TRUSTED_PROXIES` | empty       | Reverse proxies in front of Cevarr: addresses or ranges, separated by commas.                       |

## Config file

`$CEVARR_DATA_DIR/cevarr.config.json`:

```json
{ "modules": ["tv", "movies", "music", "books", "subtitles"] }
```

- `modules` lists the activated module ids (`tv`, `anime`, `movies`, `music`, `books`, `subtitles`). `jellyfin` and `audiobookshelf` were modules once; both are still accepted and do nothing.
- First boot with no admin serves `/setup`; setup creates the admin and writes this file.
- While `CEVARR_MODULES` or `COMPOSE_PROFILES` names modules, this file is not used, and setup shows the modules without a choice.
- Changing modules means editing this file, or that variable, and restarting. Settings shows activation and the restart requirement.

## Reverse proxy and HTTPS

TLS terminates in front of Cevarr (Caddy, Tailscale, or an ingress). The session cookie's `Secure` flag is derived from `X-Forwarded-Proto`. Security headers are set on every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a `Content-Security-Policy` limited to self-hosted assets, plus a per-request `x-request-id`.

Pages, styles and scripts leave Cevarr compressed with gzip, so the proxy does not have to do it.

Behind a proxy, set `CEVARR_TRUSTED_PROXIES` to its address or range, for example `127.0.0.1` or `172.18.0.0/16`. Without it, all visitors share the proxy's address, so five wrong passwords from anyone lock everybody out of the login for 15 minutes. With it, Cevarr reads the visitor's address from `X-Forwarded-For`, which the proxy must set. List only proxies: whoever is on the list can name any address. The log line `login failed` shows the address that was counted, so without the setting it shows the proxy's.

## Health check

`GET /health` returns `{ ok: true, db: true, version: "0.1.0" }` when the database is reachable. Use it for container healthchecks and load-balancer checks.
