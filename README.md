# Cevarr

Self-hosted media automation that replaces the arr stack (Sonarr/Radarr/Lidarr) for a single admin.

One Bun process, one SQLite database, server-rendered pages, no client framework. Tracks TV series, movies, music albums and books, searches Torznab/Newznab indexers, grabs through qBittorrent, imports and renames files, and upgrades to a quality cutoff — with one queue, history, and calendar. Optional modules download subtitles and keep Jellyfin and Audiobookshelf up to date.

## Stack

| Layer       | Choice                          |
| ----------- | ------------------------------- |
| Runtime     | Bun 1.5.0                       |
| Language    | TypeScript strict               |
| HTTP/UI     | Elysia + Elysia JSX             |
| DB          | `bun:sqlite`, WAL, foreign keys |
| Scheduling  | In-process scheduler            |
| Lint/format | `bun lint` + `bun fmt`          |
| Tests       | `bun test`                      |

Data lives in a single SQLite file at `$CEVARR_DATA_DIR/cevarr.db`. Cevarr backs it up every day, see [Backup and restore](#backup-and-restore).

## Quick start

### Locally

```sh
# Clone and install
git clone https://github.com/cevdetch/cevarr.git
cd cevarr
bun install --frozen-lockfile

# Run (data dir defaults to ./data)
bun run dev

# Open http://127.0.0.1:3000/setup and create the admin account.
```

### With Docker

```sh
docker build -t cevarr .
docker run -d \
  --name cevarr \
  -p 3000:3000 \
  -v cevarr-data:/data \
  cevarr

# Open http://localhost:3000/setup and create the admin account.
```

### With Docker Compose (Cevarr + qBittorrent)

`compose.yaml` runs Cevarr next to qBittorrent and shares one media tree:

```sh
mkdir -p ~/cevarr/{data,qbittorrent,downloads/movies,downloads/tv,downloads/music,downloads/albums}
ln -sfn downloads/movies ~/cevarr/movies
ln -sfn downloads/tv ~/cevarr/tv
docker compose up -d --build
```

Media layout: qBittorrent categories `movies` and `tv` save to
`/downloads/movies` and `/downloads/tv` inside the shared `~/cevarr/downloads`
tree; Cevarr mounts that tree once, as `/media`, so the same folders are its
libraries `/media/movies` and `/media/tv` and an import is a hardlink. The
`~/cevarr/movies` and `~/cevarr/tv` symlinks let Jellyfin (or any other
container) mount the libraries without knowing the category layout. Music is downloaded
to `/downloads/music` and imported to `/media/albums`, see [Music](#music). Cevarr creates the qBittorrent category (with its
save path) automatically on the first grab per module.

The stack tracks `ghcr.io/hotio/qbittorrent:latest`; run `docker compose pull` and
`docker compose up -d` to pick up a newer qBittorrent. Cevarr is built on the
`oven/bun` image of the same version as `packageManager` in `package.json`.

| Service     | URL                   | Data                                         |
| ----------- | --------------------- | -------------------------------------------- |
| Cevarr      | http://localhost:3000 | `~/cevarr/data`                              |
| qBittorrent | http://localhost:9999 | `~/cevarr/qbittorrent`, `~/cevarr/downloads` |

qBittorrent writes to `~/cevarr/downloads` as `/downloads`; Cevarr sees the same
directory as `/media`, and a path mapping translates between the two. Set
`CEVARR_ROOT` (and optionally `PUID`, `PGID`, `TZ`) in a `.env` file to move the
tree elsewhere:

```sh
CEVARR_ROOT=/srv/cevarr
PUID=1000
PGID=1000
TZ=Europe/Zurich
```

On first start qBittorrent prints a temporary admin password to its container log
(`docker compose logs qbittorrent`); log in at http://localhost:9999 and change
it. Then:

1. In qBittorrent, set Options → Downloads → Default Save Path to `/downloads`
   (the shared volume) and set
   Options → Connection → Listening Port to `6881` (the port compose publishes).
   Cevarr creates the `movies`/`tv`/`music` categories (save paths `/downloads/movies`,
   `/downloads/tv`, `/downloads/music`) automatically on the first grab.
2. In Cevarr, add the download client with base URL `http://qbittorrent:9999`,
   the qBittorrent credentials, categories `movies`/`tv`/`music`, and the path mapping
   `/downloads` → `/media`. On a new installation `compose.yaml` has already added
   this client; only the password may be missing.

#### Upgrading from separate mounts

Earlier versions of `compose.yaml` mounted `/downloads`, `/media/movies` and `/media/tv`
separately. A hardlink cannot cross mounts, so every import was a copy. In this order:

1. In Cevarr, open Settings → Download clients, edit the client, and set
   **Remote download path** to `/downloads` and **Local download path** to `/media`.
   Torrents saved directly in `/downloads` wait for the next step; their imports are tried again.
2. Update `compose.yaml` and run `docker compose up -d --build`.

Library folders and Jellyfin's paths stay as they are. History says so when an import was
copied although hardlinks are chosen, and the log has the reason.

### Indexers and the optional Jackett service

Cevarr searches indexers over the Torznab protocol — an XML feed, not a website.
Sites like The Pirate Bay or 1337x.to are HTML pages with no machine endpoint, so
their base URLs can't be added directly (the same limitation Radarr and Sonarr
have; the *arr stack solves it with a scraping proxy like Prowlarr or Jackett).

| Indexer                        | Torznab URL                                                        | API key                  |
| ------------------------------ | ------------------------------------------------------------------ | ------------------------ |
| Torlock                        | `https://www.torlock.com/torznab`                                  | none                     |
| Jackett (all configured sites) | `http://jackett:9117/api/v2.0/indexers/all/results/torznab/api`    | Jackett dashboard key    |
| Jackett (per indexer)          | `http://jackett:9117/api/v2.0/indexers/{name}/results/torznab/api` | Jackett dashboard key    |
| SearchMagnetLink               | `https://www.searchmagnetlink.com/api`                             | free key from their site |

`compose.yaml` ships an optional Jackett service behind the `jackett` profile:

```sh
mkdir -p ~/cevarr/jackett
docker compose --profile jackett up -d
```

Open http://localhost:9117, enable the sites you want (1337x, The Pirate Bay,
TorrentGalaxy, YTS, EZTV…). Then enter `http://jackett:9117` and the API key shown in the
Jackett dashboard under Settings → Indexers → Jackett, and choose **Sync from Jackett**. It adds
one indexer for each tracker configured in Jackett, and Cevarr looks for new ones once a day.
A sync leaves the name, scope, priority and state of the indexers it finds alone, and removes
none: remove an indexer yourself when its tracker is gone from Jackett.

A manual search shows what was found after 3 seconds and names the indexers that are still
searching. Search again a little later to add their releases, which Jackett has cached by then.

A feed can also be added by hand with the same API key:

- **Aggregate feed** — `http://jackett:9117/api/v2.0/indexers/all/results/torznab/api` — every configured Jackett indexer in one row, searched at the same time. The simplest setup. It answers when the slowest site has; after 70 seconds the results of all sites are lost, so remove sites that are slow or find nothing. Disable it when the trackers have indexers of their own.
- **Per-indexer feeds** — `http://jackett:9117/api/v2.0/indexers/{name}/results/torznab/api` — one Cevarr indexer row per Jackett tracker, each with its own caps, priority, and health. Use it to prefer a site, or for one that is often slow.

Cevarr asks for the categories of what it looks for, and Jackett leaves out the sites that
have none of them:

| Library | Categories                          |
| ------- | ----------------------------------- |
| Movies  | 2000 Movies, 5070 Anime, 8000 Other |
| TV      | 5000 TV, 8000 Other                 |
| Music   | 3000 Audio, 8000 Other              |
| Books   | 3030, 7000, 7020 and 8000 Other     |

Books ask for 3030 Audiobook, 7000 Books and 7020 EBook, for ebooks and audiobooks alike.
Other is asked for everywhere because many sites file ordinary films, episodes, albums and books
there. The title of a release decides whether it fits, not its category.

#### Sites behind Cloudflare

Some sites, 1337x among them, answer with a Cloudflare challenge, and Jackett reports
"Challenge detected but FlareSolverr is not configured". The `jackett` profile also starts
[FlareSolverr](https://github.com/FlareSolverr/FlareSolverr), which solves it in a browser.
In the Jackett dashboard, under Jackett Configuration, set **FlareSolverr API URL** to
`http://flaresolverr:8191`, keep the timeout, and apply.

The first search of such a site starts a browser and takes up to a minute; Jackett then reuses
the solved challenge until it expires. Cloudflare changes its challenges, so this can stop working until FlareSolverr is
updated: `docker compose --profile jackett pull flaresolverr`, then `up -d` as above. Keep a few
sites without a challenge as well.

Torlock works keyless as a direct Torznab feed, but its catalogue is small; Jackett is
the reliable way to reach the big sites.

Tag releases for a movie is searched as "`<title> <year>`", so titles from TMDB
map onto indexer queries directly.

## Music

The music module replaces Lidarr. Artists and albums come from [MusicBrainz](https://musicbrainz.org), covers from the [Cover Art Archive](https://coverartarchive.org); neither needs an account.

A new installation offers it in setup. An existing one:

1. Create the library folder: `mkdir -p ~/cevarr/downloads/{music,albums}`.
2. Add `"music"` to `modules` in `$CEVARR_DATA_DIR/cevarr.config.json` and restart.
3. In Settings → Root folders, add `/media/albums` for Music. Do not use `/media/music`: the downloads are there, and a player would list every album twice.
4. In Jellyfin, add a music library for the same folder. `compose.yaml` mounts it as `/media/albums`.
5. Open Music → Add music, search for an artist, and choose the albums.

Any Torznab indexer with audio categories works, also through Prowlarr or Jackett.

### Quality

An artist has a quality profile for its new albums, and each album can have another one.

| Profile                 | Takes                                                                          |
| ----------------------- | ------------------------------------------------------------------------------ |
| Lossless, MP3 meanwhile | FLAC at once. An MP3 only after a day without a FLAC, replaced by a FLAC later |
| Lossless                | FLAC only                                                                      |
| Hi-Res                  | 24 bit FLAC; 16 bit after a day, replaced by 24 bit later                      |
| MP3                     | MP3 320, V0 or 256                                                             |

Settings → Quality profiles changes them or adds others: every quality gets a rank or is left out. After an import the quality is read from the files, not from the release title.

### Import

An album is imported when every track has its file. The files decide which edition it is, unless you chose one on the album page. A download that does not fit waits, and the album page says why; there you choose the edition and the track of each file.

Files whose tags name the right album, artist, title and numbers are hardlinked. Others are copied and the copy gets the right tags, so a file that is being seeded never changes. Tags are written to FLAC, MP3 and M4A; other formats keep theirs. Files are named `Artist/Album (Year)/01 - Title.flac`; the naming template in the settings is for videos.

One file for a whole album with a CUE sheet is not split, and discographies are not taken.

### What is sent to MusicBrainz

Searches send the artist name you type; lookups send MusicBrainz ids. Requests carry Cevarr's name and version, and a contact only if you enter one in Settings → Metadata. Cevarr asks at most once a second, so a large catalogue takes a moment.

## Books

The books module manages ebooks and audiobooks. Books and authors come from [Open Library](https://openlibrary.org), with the original language and the series from [Inventaire](https://inventaire.io); neither needs an account.

A new installation offers it in setup. An existing one:

1. Create the folders: `mkdir -p ~/cevarr/downloads/{ebooks,audiobooks}`.
2. Add `"books"` to `modules` in `$CEVARR_DATA_DIR/cevarr.config.json` and restart.
3. In Settings → Root folders, add `/media/ebooks` for Ebooks and `/media/audiobooks` for Audiobooks.
4. Open Books → Add book, search by title or author, choose the language and the formats. A book Open Library lacks can be added by hand.

A book is one entry, and each of its two formats has its own quality profile, root folder and files. The book language decides which title is searched for. Its default, the original language or a fixed one, is under Settings → Metadata. Following an author adds the books that appear afterwards.

To read and listen, see [Audiobookshelf](#audiobookshelf).

### What is sent to Open Library and Inventaire

Open Library receives the titles and author names you type, the ids of the books and authors looked up, and requests for their covers. Inventaire receives Open Library ids and, when those are unknown to it, a book's title. Requests carry Cevarr's name and version, and a contact only if you enter one in Settings → Metadata; it goes to both. Cevarr asks each at most once a second.

## Subtitles

The subtitles module puts subtitle files beside the videos of the movie and TV libraries, from [Gestdown](https://api.gestdown.info), [Subf2m](https://subf2m.co) and [OpenSubtitles](https://www.opensubtitles.com), and from the files that come with a download. It does nothing until languages are chosen.

| Source                | Media             | Needs                      |
| --------------------- | ----------------- | -------------------------- |
| Files in the download | Movies and series | Nothing; on by default     |
| OpenSubtitles         | Movies and series | Your own account; optional |
| Gestdown              | Series            | Nothing; on by default     |
| Subf2m                | Movies and series | Nothing; on by default     |

Gestdown and Subf2m are unofficial community sites that can change or stop at any time. A source that answers with a challenge or a refusal is paused, and the overview says so.

Many releases bring `.srt` files of their own, often in `Subs/`. As such a download is imported, those in a wanted, missing language are taken before any site is asked and count as an exact match. A file's name has to state its language and, among several videos, which one it belongs to. A download that is a single video file brings none.

A new installation offers it in setup. An existing one adds `"subtitles"` to `modules` in `$CEVARR_DATA_DIR/cevarr.config.json` and restarts.

### Settings

Under Subtitles → Subtitle settings:

| Setting                          | Meaning                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| Languages                        | Most preferred first, each as normal, SDH, or forced.                                    |
| One language is enough           | A video with any one of the languages needs no others. Off by default.                   |
| Count subtitles inside the video | Text tracks in Matroska and WebM files count as present. On by default; MP4 is not read. |
| Minimum match                    | For automatic downloads: this exact file, the same source (default), or any release.     |
| Sources                          | A switch each for Files in the download, Gestdown and Subf2m.                            |
| Account                          | Optional: your OpenSubtitles username and password, with its download quota.             |

Videos are searched after each import and every six hours. Each video's page lists what it has and lets you search, download, replace or block a subtitle, or exclude the title. A file that Cevarr did not write, or that changed since it did, is never overwritten or removed.

If a download gives no subtitle, automatic searches skip that file for seven days; its page shows until when, and a changed file or a search or download there ends the wait. A folder that refuses a write is left alone for the rest of the run. A subtitle is blocklisted when it is not usable text, is too large, or is gone from its source; the page of a manual search offers **Allow again** for it. Trouble with the download host blocks nothing.

### What is sent to OpenSubtitles

A search sends the title's TMDB id, the season and episode numbers of an episode, the wanted languages, and a hash of the video file. A title without a TMDB id is searched by the hash and the languages alone, and only exact-file matches are taken. Signing in sends the account, and requests carry Cevarr's name, version and application key.

### What is sent to Gestdown

A search for an episode sends the series' TVDB id, the season and episode numbers, and the wanted languages; a download sends the subtitle's id. Requests carry Cevarr's name and version. Movies are not searched there.

### What is sent to Subf2m

A search sends the title, the year, the season of an episode, and the wanted languages, as part of page addresses; a download sends the subtitle's address. Requests carry Cevarr's name and version. A title without an IMDb id is not searched there.

## Configuration

### Environment variables

| Variable                 | Default     | Meaning                                                                       |
| ------------------------ | ----------- | ----------------------------------------------------------------------------- |
| `CEVARR_DATA_DIR`        | `./data`    | Directory holding the SQLite DB and config file.                              |
| `CEVARR_HOST`            | `127.0.0.1` | Host the server binds to.                                                     |
| `CEVARR_PORT`            | `3000`      | Port the server listens on.                                                   |
| `CEVARR_LOG_LEVEL`       | `info`      | `debug`, `info`, `warn`, or `error`. JSON lines to stdout.                    |
| `CEVARR_TRUSTED_PROXIES` | empty       | Reverse proxies in front of Cevarr: addresses or ranges, separated by commas. |

### Config file

`$CEVARR_DATA_DIR/cevarr.config.json`:

```json
{ "modules": ["tv", "movies", "music", "books", "subtitles", "jellyfin", "audiobookshelf"] }
```

- `modules` lists the activated module ids (`tv`, `movies`, `music`, `books`, `subtitles`, `jellyfin`, `audiobookshelf`).
- First boot with no admin serves `/setup`; setup creates the admin and writes this file.
- Changing modules means editing this file and restarting. Settings shows activation and the restart requirement.

## Jellyfin

The Jellyfin module has Jellyfin look at a library again as soon as Cevarr adds, replaces or removes a video or a subtitle in it, instead of after Jellyfin's own wait of a minute or its next scheduled scan.

1. Add `"jellyfin"` to `modules` in `$CEVARR_DATA_DIR/cevarr.config.json` and restart.
2. In Jellyfin, create a key under Dashboard → API Keys. Such a key gives full access to Jellyfin.
3. In Cevarr, open Jellyfin, enter the address (`http://jellyfin:8096` with `compose.yaml`) and the key, and save.

Changes within five seconds share one refresh. When Jellyfin does not answer, Cevarr tries again after a minute, then less often, up to once an hour; what is waiting is lost when Cevarr restarts. A file under a path that no Jellyfin library has refreshes all libraries. A video that is already playing lists a new subtitle once it is started again.

## Audiobookshelf

The Audiobookshelf module has [Audiobookshelf](https://www.audiobookshelf.org) scan a book library again as soon as Cevarr adds, replaces or removes a file in it.

`compose.yaml` has an Audiobookshelf service that starts only with its profile.

1. Create the folders before the first start. Docker creates a missing one as root, and then it cannot be written to: `mkdir -p ~/cevarr/downloads/{ebooks,audiobooks} ~/cevarr/audiobookshelf/{config,metadata}`.
2. Start it with `docker compose --profile audiobookshelf up -d`.
3. Open http://localhost:13378 and create the root user, which is the first login.
4. Add two libraries of type Books, one for `/media/ebooks` and one for `/media/audiobooks`. Turn on "Audiobooks only" for the audio one.
5. Under Settings → API Keys, create a key for an active user. With an admin's key Cevarr can ask for a scan. Another user's key can do less, and Audiobookshelf then finds new files by itself.
6. Add `"audiobookshelf"` to `modules` in `$CEVARR_DATA_DIR/cevarr.config.json` and restart.
7. In Cevarr, open Audiobookshelf, enter the address (`http://audiobookshelf` with `compose.yaml`) and the key, and save. The page names the book libraries it found and warns about a folder that is not a root folder in Cevarr.

The two library folders are mounted read-only, so uploading and deleting files in Audiobookshelf does not work there. Think twice before removing `:ro`: as its code reads, "merge to m4b" and "embed metadata" rewrite the file in place, which would damage a torrent that still seeds it through a hardlink.

Changes within five seconds share one scan. When Audiobookshelf does not answer, Cevarr tries again after a minute, then less often, up to once an hour; what is waiting is lost when Cevarr restarts.

## First-run flow

1. Start the server (`bun run dev` or `docker run`).
2. Open `/setup`, create the admin username and password.
3. Log in at `/`. The password is changed under Settings → Account.
4. Add a TMDB API key under Settings → Metadata (get one from [themoviedb.org](https://www.themoviedb.org/)).
5. Add an indexer (Torznab/Newznab) and a download client (qBittorrent) under Settings.
6. Add a root folder and a quality profile.
7. Add a movie or series via TMDB search, monitor it, and let search/grab/import run.

## Health

`GET /health` returns `{ ok: true, db: true, version: "0.1.0" }` when the database is reachable. Use it for container healthchecks and load-balancer checks.

## Backup and restore

Cevarr makes a backup once a day while it runs, and one before an update changes the database; when the one before an update fails, Cevarr does not start and leaves the database as it is. Settings → Backups lists, downloads, restores and deletes them, and makes one on request. The last 7 of each kind are kept in `$CEVARR_DATA_DIR/backups`. A failed daily backup shows on the dashboard.

A backup is one file: a copy of the database, with `cevarr.config.json` stored inside. Sign-ins are left out, media files too. The folder is on the same disk as the database, so store a copy somewhere else as well. Backups contain your saved passwords and API keys in readable form.

To restore, choose Restore at a backup in Settings → Backups, or upload one, then restart Cevarr. The file is checked first: Cevarr refuses one that is damaged, not a Cevarr backup or from a newer version. At the restart it replaces the database and `cevarr.config.json`; what was there before is kept as a backup of the kind "Before a restore". Then log in with the password from the restored backup. On a new installation, finish the setup first.

An upload can be up to 128 MB. Copy a larger file into `$CEVARR_DATA_DIR/backups` under its original name, and it shows in the list.

When Cevarr does not start at all, restore by hand with the app stopped:

```sh
cd "$CEVARR_DATA_DIR"
mv cevarr.db cevarr.db.old
rm -f cevarr.db-wal cevarr.db-shm
cp backups/cevarr-2026-12-28T030000Z-daily.db cevarr.db
```

If `cevarr.config.json` is lost too, take it from the backup before starting: `sqlite3 cevarr.db "SELECT config FROM cevarr_backup" > cevarr.config.json`.

## Credits

Metadata and artwork of movies and series come from [TMDB](https://www.themoviedb.org/). This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB. See the [TMDB terms of use](https://www.themoviedb.org/api-terms-of-use).

With a TheTVDB key, episode numbers are provided by [TheTVDB](https://thetvdb.com/). Please consider adding missing information or [subscribing](https://thetvdb.com/subscribe). It needs an [API key](https://thetvdb.com/api-information) and the PIN of a subscription.

Subtitles provided by [OpenSubtitles.com](https://opensubtitles.com), for those who sign in with an account there.

The keys are masked in the UI.

## Development

```sh
bun run dev        # watch mode
bun test           # test suite
bun run typecheck  # bun check
bun run lint       # bun lint --type-aware
bun run format     # bun fmt
bun run knip       # unused files, exports and dependencies
bun run verify     # test + typecheck + lint + format check + knip (the gate)
```

`bun run verify` is the gate and must pass on every change. A pre-commit hook runs it automatically.

## Architecture summary

- **Core**: shared services — auth, settings, scheduling, indexers, download clients, queue, history, calendar.
- **Modules**: install-time optional feature areas. TV, movies, music, books, subtitles, Jellyfin and Audiobookshelf; each declares routes, nav, jobs, events, and settings through a typed manifest.
- **Automation loop**: add item → search → grab → download → import → upgrade.
- **Data**: single SQLite file; migrations are raw SQL, applied per `(scope, version)`, idempotent and additive.

## Ticket map

| #   | Ticket                                         | Status |
| --- | ---------------------------------------------- | ------ |
| 01  | Project skeleton, config, DB, migrations, gate | done   |
| 02  | Auth and first-run setup                       | done   |
| 03  | App shell, settings, CSS foundation            | done   |
| 04  | Module registry and activation                 | done   |
| 05  | TMDB metadata and item search                  | done   |
| 06  | Indexer registry and Torznab adapter           | done   |
| 07  | Release parsing and quality profiles           | done   |
| 08  | qBittorrent and grab                           | done   |
| 09  | Import pipeline                                | done   |
| 10  | Movies module end-to-end                       | done   |
| 11  | TV module end-to-end                           | done   |
| 12  | RSS sync, backlog, scheduler                   | done   |
| 13  | Calendar, queue, history                       | done   |
| 14  | Library scan                                   | done   |
| 15  | Blocklist and failures                         | done   |
| 16  | Packaging and docs                             | done   |

## Production notes

### `bun run start`

```sh
CEVARR_DATA_DIR=/data CEVARR_HOST=0.0.0.0 CEVARR_PORT=3000 bun run start
```

`bun run start` serves the app; `bun run dev` watches for file changes. Logs go to stdout as JSON; the app handles SIGINT/SIGTERM for graceful shutdown.

### systemd example

`/etc/systemd/system/cevarr.service`:

```ini
[Unit]
Description=Cevarr media automation
After=network.target

[Service]
Type=simple
User=cevarr
Group=cevarr
WorkingDirectory=/opt/cevarr
Environment=CEVARR_DATA_DIR=/data
Environment=CEVARR_HOST=0.0.0.0
Environment=CEVARR_PORT=3000
Environment=CEVARR_LOG_LEVEL=info
ExecStart=/usr/bin/bun run src/index.ts
Restart=on-failure
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

### Reverse proxy / TLS

TLS terminates in front of Cevarr (Caddy, Tailscale, or an ingress). The session cookie's `Secure` flag is derived from `X-Forwarded-Proto`. Security headers are set on every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a `Content-Security-Policy` limited to self-hosted assets, plus a per-request `x-request-id`.

Behind a proxy, set `CEVARR_TRUSTED_PROXIES` to its address or range, for example `127.0.0.1` or `172.18.0.0/16`. Without it, all visitors share the proxy's address, so five wrong passwords from anyone lock everybody out of the login for 15 minutes. With it, Cevarr reads the visitor's address from `X-Forwarded-For`, which the proxy must set. List only proxies: whoever is on the list can name any address. The log line `login failed` shows the address that was counted, so without the setting it shows the proxy's.

### Security

- Data dir is created with mode `0700`; the DB file is `0600`.
- Changing the password under Settings → Account logs out every other device; "Log out everywhere" there ends all sessions.
- Lost password: run `docker compose exec cevarr ./cevarr reset-password`, or without Docker `bun run src/index.ts reset-password` with the same `CEVARR_DATA_DIR` as the server. It asks for a new password and ends all sessions; Cevarr can keep running.
- The session cookie is `HttpOnly`, `SameSite=Lax`, 30-day expiry.
- Five wrong passwords from one address (IPv6: one /64) block further tries from there for 15 minutes. Behind a proxy, see above.
- Secrets live in SQLite and are masked in the UI; never log cookie values or session IDs.
- Passwords and API keys are stored in readable form in the database, and so in every backup. Keep backups private, and encrypt the copies you store elsewhere.

## License

Private.
