# Security and accounts

- Data dir is created with mode `0700`; the DB file is `0600`.
- Changing the password under Settings → Account logs out every other device; "Log out everywhere" there ends all sessions.
- Settings → Members creates accounts for other people. A member can ask for titles, see how those requests are doing and change their own password; every other page is refused. Disabling an account logs it out at once.
- With Jellyfin connected under Media servers, Settings → Members → Add from Jellyfin turns its users into members, one by one. They sign in with their name and password from Jellyfin. Cevarr passes the password to that server for the check and never stores it, so use `https` for the address when Jellyfin is on another network. Someone who is disabled or removed in Jellyfin cannot sign in again, but stays signed in here until you disable the member too. Setting a password for such a member replaces signing in with Jellyfin.
- What members ask for waits under Requests, with the number in the sidebar. Approving a title adds it to its library, monitored, and starts the search; a new album of an artist in the library takes the folder and the quality profile of that artist. A refusal can carry a reason, which the member sees. Settings → Members → Approve all adds what a member asks for without waiting for you.
- Settings → Notifications sends messages through ntfy, to a Discord channel, or as JSON to a webhook. Choose for each what it is about: a member's request, an import, a download that failed or needs you, and a client, an indexer or a folder that is out of reach. Several messages of one kind within ten seconds arrive as one. Nothing is sent until you enter an address.
- Members can hear on their phone that something they asked for is ready: once Settings → Notifications has an ntfy server, each can enter a topic of their own under Account. Their messages go to that server only, with its access token when there is one.
- Lost password: a member gets a new one from the admin, under Settings → Members. For the admin, run `docker compose exec cevarr ./cevarr reset-password`, or without Docker `bun run src/index.ts reset-password` with the same `CEVARR_DATA_DIR` as the server. It asks for a new password and ends all sessions of that account; Cevarr can keep running. It means the first admin, unless you add an account name after `reset-password`.
- The session cookie is `HttpOnly`, `SameSite=Lax`, 30-day expiry.
- Five wrong passwords from one address (IPv6: one /64) block further tries from there for 15 minutes. Behind a proxy, set [`CEVARR_TRUSTED_PROXIES`](configuration.md#reverse-proxy-and-https).
- The keys for the API and the calendar address are stored as fingerprints only. Restoring a backup brings back the ones it was made with.
- Secrets live in SQLite and are masked in the UI; never log cookie values or session IDs.
- Passwords and API keys are stored in readable form in the database, and so in every backup. Keep backups private, and encrypt the copies you store elsewhere.

To report a vulnerability, see the [security policy](https://github.com/cevdetch/cevarr/security/policy).
