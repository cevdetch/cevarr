# Installation

Cevarr runs best with Docker Compose, beside the programs it works with. Docker alone and running from source work too.

## Docker Compose

Clone the repository first; the commands on this page run inside it:

```sh
git clone https://github.com/cevdetch/cevarr.git
cd cevarr
```

`compose.yaml` runs Cevarr and, beside it, the services you pick, all on one media tree.
Create the folders first; Docker creates a missing one as root, and then Cevarr cannot write to it:

```sh
mkdir -p ~/cevarr/{data,navidrome,audiobookshelf/{config,metadata}}
mkdir -p ~/cevarr/downloads/{movies,tv,anime,music,albums,ebooks,audiobooks}
ln -sfn downloads/movies ~/cevarr/movies
ln -sfn downloads/tv ~/cevarr/tv
```

Then say in one line what the stack is for, in a file named `.env` beside `compose.yaml`, and start it:

```sh
echo 'COMPOSE_PROFILES=movies,tv,subtitles,jackett,jellyfin' >> .env
docker compose up -d --build
```

| For                       | `COMPOSE_PROFILES=`                                      |
| ------------------------- | -------------------------------------------------------- |
| Movies, like Radarr       | `movies,jackett,jellyfin`                                |
| Series, like Sonarr       | `tv,jackett,jellyfin`                                    |
| Anime                     | `anime,jackett,jellyfin`                                 |
| Movies, series, subtitles | `movies,tv,subtitles,jackett,jellyfin`                   |
| Music, like Lidarr        | `music,jackett,navidrome`                                |
| Books, like Readarr       | `books,jackett`                                          |
| Everything                | `movies,tv,anime,music,books,subtitles,jackett,jellyfin` |

The line names two things:

- **Modules**: `movies`, `tv`, `anime`, `music`, `books`, `subtitles`. Cevarr runs exactly these, and setup has nothing left to choose. A module brings the service that nothing else here can replace: qBittorrent for the first five, and Audiobookshelf for `books`.
- **Services you choose between**: `sabnzbd` for usenet, beside torrents or instead of them, `jackett` or `prowlarr` for indexers, and `jellyfin`, `plex`, `emby` or, for music, `navidrome` to play the library. Name the one you like, or none if you have it elsewhere.

| Profile          | Service                     | In the browser             | For Cevarr                |
| ---------------- | --------------------------- | -------------------------- | ------------------------- |
| `qbittorrent`    | Downloads                   | http://localhost:9999      | `http://qbittorrent:9999` |
| `sabnzbd`        | Downloads from usenet       | http://localhost:8080      | `http://sabnzbd:8080`     |
| `jackett`        | Indexers, with FlareSolverr | http://localhost:9117      | `http://jackett:9117`     |
| `prowlarr`       | Indexers, with FlareSolverr | http://localhost:9696      | `http://prowlarr:9696`    |
| `jellyfin`       | Movies, series and music    | http://localhost:8096      | `http://jellyfin:8096`    |
| `emby`           | Movies, series and music    | http://localhost:8097      | `http://emby:8096`        |
| `plex`           | Movies, series and music    | http://localhost:32400/web | `http://plex:32400`       |
| `navidrome`      | Music                       | http://localhost:4533      | `http://navidrome:4533`   |
| `audiobookshelf` | Ebooks and audiobooks       | http://localhost:13378     | `http://audiobookshelf`   |

- Without a module in the line you choose the modules in setup, which then shows the line that fits them. Settings → Modules shows it too.
- Changing the modules in the line changes what Cevarr runs. A module left out disappears from Cevarr, and its data stays for when it comes back.
- To run Cevarr with modules but without the services they bring, such as a qBittorrent you have already, name only services in `COMPOSE_PROFILES` and put the modules in `CEVARR_MODULES`. Subtitles for videos you already have, like Bazarr: `COMPOSE_PROFILES=jellyfin` and `CEVARR_MODULES=movies,tv,subtitles`. Subtitles need the movie, TV or anime module, and a library scan takes in the videos.
- Add the libraries `/media/movies`, `/media/tv`, `/media/anime` and `/media/albums` in Jellyfin, Emby or Plex, for the modules you run.
- Anime is off until you choose it. It has its own folder, download category and quality profile, and a series is in TV or in Anime, never in both. Its page moves it from one to the other with its files, as long as both folders are on one filesystem. Before an existing stack is updated, create `~/cevarr/downloads/anime`, since the media servers mount it.
- Navidrome has its folder already, so there is no library to add.
- Plex needs a token from https://plex.tv/claim on its first start. It lasts four minutes: add `PLEX_CLAIM=` with the token to `.env` right before starting, and remove it afterwards.
- A service taken off the list keeps running until you stop it, for example with `docker compose stop jackett`.
- Use `.env` and not `--profile`: Cevarr reads the line too.

### Upgrading from an always-on qBittorrent

qBittorrent has a profile now. Before updating `compose.yaml`, name it and every other service you
use in `.env`, or updates pass them by:

```sh
COMPOSE_PROFILES=qbittorrent,jackett,jellyfin
```

### Folders and qBittorrent

Media layout: qBittorrent categories `movies` and `tv` save to
`/downloads/movies` and `/downloads/tv` inside the shared `~/cevarr/downloads`
tree; Cevarr mounts that tree once, as `/media`, so the same folders are its
libraries `/media/movies` and `/media/tv` and an import is a hardlink. The
`~/cevarr/movies` and `~/cevarr/tv` symlinks let Jellyfin (or any other
container) mount the libraries without knowing the category layout. Music is downloaded
to `/downloads/music` and imported to `/media/albums`, see [Music](libraries.md#music). Cevarr creates the qBittorrent category (with its
save path) automatically on the first grab per module.

The stack tracks `ghcr.io/hotio/qbittorrent:latest`; run `docker compose pull` and
`docker compose up -d` to pick up a newer qBittorrent. Cevarr is built on the
`oven/bun` image of the same version as `packageManager` in `package.json`.

Cevarr is at http://localhost:3000 and keeps its data in `~/cevarr/data`. Every service has a folder
of its own beside it, such as `~/cevarr/qbittorrent`.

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

A torrent that makes no progress for 24 hours is removed from qBittorrent with its partial files. Its release is blocked and Cevarr searches for another one, at most three times a day for one title. Time paused, in the queue of qBittorrent or without an answer from it does not count. Settings → Download clients changes the hours; 0 turns it off.

Torrents stay in qBittorrent after their import. **Remove torrent after import** in the same place changes that: at once, or when it has finished seeding. The second follows the limits of qBittorrent: set a ratio or time under Options → BitTorrent → Seeding Limits, with the action to stop the torrent. Cevarr then removes the torrents it added and imported, with their files; the library keeps its own. A torrent you stop yourself before it reaches a limit stays, and so does one imported before Cevarr had this option.

### Upgrading from separate mounts

Earlier versions of `compose.yaml` mounted `/downloads`, `/media/movies` and `/media/tv`
separately. A hardlink cannot cross mounts, so every import was a copy. In this order:

1. In Cevarr, open Settings → Download clients, edit the client, and set
   **Remote download path** to `/downloads` and **Local download path** to `/media`.
   Torrents saved directly in `/downloads` wait for the next step; their imports are tried again.
2. Update `compose.yaml` and run `docker compose up -d --build`.

Library folders and Jellyfin's paths stay as they are. History says so when an import was
copied although hardlinks are chosen, and the log has the reason.

## Docker alone

```sh
docker build -t cevarr .
docker run -d \
  --name cevarr \
  -p 3000:3000 \
  -v cevarr-data:/data \
  cevarr

# Open http://localhost:3000/setup and create the admin account.
```

## From source

You need [Bun](https://bun.com) in the version that `packageManager` in `package.json` names.

```sh
git clone https://github.com/cevdetch/cevarr.git
cd cevarr
bun install --frozen-lockfile
bun run start
```

Cevarr then answers at http://127.0.0.1:3000 and keeps its data in `./data`. [Configuration](configuration.md) has the variables that change this.

## As a systemd service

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

## First steps

1. Start Cevarr.
2. Open `/setup`, create the admin username and password.
3. Log in at `/`. The password is changed under Settings → Account.
4. Add a TMDB API key under Settings → Metadata (get one from [themoviedb.org](https://www.themoviedb.org/)).
5. Add an indexer (Torznab/Newznab) and a download client (qBittorrent or SABnzbd) under Settings.
6. Add a root folder and a quality profile.
7. Add a movie or series via TMDB search, monitor it, and let search/grab/import run.

## On a phone

Cevarr can be installed like an app, with its own icon and a bar at the bottom for the main pages.

- **Android, Chrome:** open the menu, choose Add to Home screen, then Install. Chrome installs it as an app only from an `https` address, see [Reverse proxy and HTTPS](configuration.md#reverse-proxy-and-https); from an `http` address you get a shortcut that opens in the browser.
- **iPhone, Safari:** open the share menu and choose Add to Home Screen.

It needs a connection to the server; there is no offline mode.
