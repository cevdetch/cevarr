# Cevarr

Self-hosted media automation that replaces the arr stack (Sonarr/Radarr/Lidarr) for a single admin.

One Bun process, one SQLite database, server-rendered pages, no client framework. Tracks TV series, anime, movies, music albums and books, searches Torznab/Newznab indexers, grabs through qBittorrent and SABnzbd, imports and renames files, and upgrades to a quality cutoff — with one queue, history, and calendar. It keeps Jellyfin, Emby, Plex, Navidrome and Audiobookshelf up to date, and an optional module downloads subtitles.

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

### With Docker Compose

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

#### Upgrading from an always-on qBittorrent

qBittorrent has a profile now. Before updating `compose.yaml`, name it and every other service you
use in `.env`, or updates pass them by:

```sh
COMPOSE_PROFILES=qbittorrent,jackett,jellyfin
```

#### Folders and qBittorrent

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

#### SABnzbd and usenet

Usenet needs two things from outside: an account with a usenet provider, and an indexer that lists what is posted there. With `sabnzbd` in `COMPOSE_PROFILES`:

1. Open http://localhost:8080 and enter the server and account of your provider in the wizard.
2. In SABnzbd, set Config → Folders → Temporary Download Folder to `/downloads/usenet/incomplete` and Completed Download Folder to `/downloads/usenet/complete`. Both are then on the disk of the library, so an import copies nothing.
3. In Cevarr, add a download client of the type SABnzbd with base URL `http://sabnzbd:8080`, the API key from SABnzbd's Config → General, and the path mapping `/downloads` → `/media`. **Test** checks the address and the key. Cevarr creates the categories.
4. Add your indexer under Settings → Indexers, with the type Usenet and its Newznab address, or sync it from Prowlarr. Then press **Test**: some indexers give free accounts no API access, and the message says so.

With both clients, a release from usenet is taken before a torrent of the same quality; Settings → Download clients turns that round. For usenet alone, list no module in `COMPOSE_PROFILES`, since each brings qBittorrent: `COMPOSE_PROFILES=sabnzbd,prowlarr,jellyfin` and `CEVARR_MODULES=movies,tv`.

SABnzbd downloads, repairs and unpacks; Cevarr imports what is finished, then removes the download from SABnzbd with its folder. The folder stays when it holds something else that could be imported.

- **Incomplete, broken or with a password**: the release is removed and blocked, and Cevarr searches for another one, at most three times a day for one title.
- **Full disk**: the release is not blocked. The queue says so; free up space, then retry the download in SABnzbd.
- **Paused**: SABnzbd pauses itself when the disk is nearly full, and the queue says that too.
- **Removed from the queue**: what was downloaded so far is deleted, and there is no undo.

A category folder that ends in `*`, or sorting in SABnzbd, can leave a download without a folder of its own. Cevarr then waits for an import by hand, as it cannot tell its files from others.

#### Upgrading from separate mounts

Earlier versions of `compose.yaml` mounted `/downloads`, `/media/movies` and `/media/tv`
separately. A hardlink cannot cross mounts, so every import was a copy. In this order:

1. In Cevarr, open Settings → Download clients, edit the client, and set
   **Remote download path** to `/downloads` and **Local download path** to `/media`.
   Torrents saved directly in `/downloads` wait for the next step; their imports are tried again.
2. Update `compose.yaml` and run `docker compose up -d --build`.

Library folders and Jellyfin's paths stay as they are. History says so when an import was
copied although hardlinks are chosen, and the log has the reason.

### Indexers, Jackett and Prowlarr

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

`compose.yaml` has both, each behind a profile, and Cevarr takes over the indexers of either by itself. With `jackett` in `COMPOSE_PROFILES`, open http://localhost:9117, enable the sites you want (1337x, The Pirate Bay,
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
| Anime   | 5070 Anime, 8000 Other              |
| Music   | 3000 Audio, 8000 Other              |
| Books   | 3030, 7000, 7020 and 8000 Other     |

Books ask for 3030 Audiobook, 7000 Books and 7020 EBook, for ebooks and audiobooks alike.
Other is asked for everywhere because many sites file ordinary films, episodes, albums and books
there. The title of a release decides whether it fits, not its category.

An anime episode is searched for by its season and episode and by its absolute number, such as
"One Piece 1071", and releases and files named that way are matched and imported too. The number
counts only right behind a title of the series, so a sequel with a name of its own is not taken for
the first season. The absolute numbers come from TheTVDB when it is set up; without it Cevarr counts
the regular episodes in order.

Anime is also searched for by its original title in Latin letters, such as "Sousou no Frieren", where
TMDB has one. Existing series get it with their next metadata refresh.

#### Prowlarr

With `prowlarr` in `COMPOSE_PROFILES`, open http://localhost:9696 and add your indexers. Then enter
`http://prowlarr:9696` and the API key from Prowlarr's Settings → General in Cevarr under Settings →
Indexers → Prowlarr, and choose **Sync from Prowlarr**. It works like the sync from Jackett: one
indexer for each that is enabled in Prowlarr, a look for new ones once a day, and none removed.
Usenet indexers are taken too, once there is a download client for usenet.

An indexer added by hand has the address `http://prowlarr:9696/1/api`, where 1 is its number in
Prowlarr. The sync takes it for the same one when the address before the number matches the Prowlarr
URL in Cevarr. For sites behind Cloudflare, add FlareSolverr in
Prowlarr under Settings → Indexers as a proxy, with the address `http://flaresolverr:8191` and a tag,
and give the indexer the same tag.

#### Sites behind Cloudflare

Some sites, 1337x among them, answer with a Cloudflare challenge, and Jackett reports
"Challenge detected but FlareSolverr is not configured". The `jackett` profile also starts
[FlareSolverr](https://github.com/FlareSolverr/FlareSolverr), which solves it in a browser.
In the Jackett dashboard, under Jackett Configuration, set **FlareSolverr API URL** to
`http://flaresolverr:8191`, keep the timeout, and apply.

The first search of such a site starts a browser and takes up to a minute; Jackett then reuses
the solved challenge until it expires. Cloudflare changes its challenges, so this can stop working until FlareSolverr is
updated: `docker compose pull flaresolverr`, then `docker compose up -d`. Keep a few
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

The subtitles module puts subtitle files beside the videos of the movie, TV and anime libraries, from [Gestdown](https://api.gestdown.info), [Subf2m](https://subf2m.co) and [OpenSubtitles](https://www.opensubtitles.com), and from the files that come with a download. It does nothing until languages are chosen.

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

| Variable                 | Default     | Meaning                                                                                             |
| ------------------------ | ----------- | --------------------------------------------------------------------------------------------------- |
| `CEVARR_DATA_DIR`        | `./data`    | Directory holding the SQLite DB and config file.                                                    |
| `CEVARR_HOST`            | `127.0.0.1` | Host the server binds to.                                                                           |
| `CEVARR_PORT`            | `3000`      | Port the server listens on.                                                                         |
| `CEVARR_LOG_LEVEL`       | `info`      | `debug`, `info`, `warn`, or `error`. JSON lines to stdout.                                          |
| `CEVARR_MODULES`         | empty       | Modules to run, separated by commas. When set, it wins over `COMPOSE_PROFILES` and the config file. |
| `COMPOSE_PROFILES`       | unset       | Set by `compose.yaml`: the modules to run and the services beside Cevarr.                           |
| `CEVARR_TRUSTED_PROXIES` | empty       | Reverse proxies in front of Cevarr: addresses or ranges, separated by commas.                       |

### Config file

`$CEVARR_DATA_DIR/cevarr.config.json`:

```json
{ "modules": ["tv", "movies", "music", "books", "subtitles"] }
```

- `modules` lists the activated module ids (`tv`, `anime`, `movies`, `music`, `books`, `subtitles`). `jellyfin` and `audiobookshelf` were modules once; both are still accepted and do nothing.
- First boot with no admin serves `/setup`; setup creates the admin and writes this file.
- While `CEVARR_MODULES` or `COMPOSE_PROFILES` names modules, this file is not used, and setup shows the modules without a choice.
- Changing modules means editing this file, or that variable, and restarting. Settings shows activation and the restart requirement.

## Media servers

Media servers lists the servers that show one of the active modules: Jellyfin, Emby and Plex for movies, series and music, Navidrome for music, Audiobookshelf for books. Each server has its own address, key and switch. Entering an address and a key, or signing in to Plex, switches it on; no restart is needed. A server that is switched off or not set up gets no requests, and its connection stays saved.

Changes within five seconds share one scan. When a server does not answer, Cevarr tries again after a minute, then less often, up to once an hour; what is waiting is lost when Cevarr restarts.

### Jellyfin and Emby

Cevarr has them scan a library as soon as it adds, replaces or removes a video or a subtitle in it, instead of after their own wait or next scheduled scan.

1. Create a key: in Jellyfin under Dashboard → API Keys, in the server menu of Emby under Advanced → Api Keys. Such a key gives full access to the server.
2. In Cevarr, open Media servers, enter the address (with `compose.yaml` that is `http://jellyfin:8096` or `http://emby:8096`) and the key, and save.

A file under a path that none of the libraries has makes the server scan all of them. A video that is already playing lists a new subtitle once it is started again.

### Plex

Cevarr has Plex scan the folder of a video, track or subtitle as soon as it adds, replaces or removes it.

1. In Cevarr, open Media servers and enter the address of Plex (`http://plex:32400` with `compose.yaml`).
2. Choose "Sign in with Plex" and sign in with the account that owns the server. Plex then sends the browser back to Cevarr.

Signing in is the only time Cevarr contacts plex.tv. The token it gets has no end date and is valid for the whole account; Cevarr sends it only to the address you entered. To end its access, remove Cevarr in Plex under Settings → Authorized Devices.

A file under a path that no Plex library has makes Plex scan all libraries.

### Navidrome

1. Sign in to Navidrome as an admin, open Players & API keys in the user menu and generate an API key for a player. Only the key of an admin may ask for a scan.
2. In Cevarr, enter the address and the key under Media servers.

Navidrome reads only what changed, in all its libraries at once. It ignores a request that comes during a scan, so Cevarr waits for the running one first. The API keys need a version of Navidrome that has them.

### Audiobookshelf

Cevarr has [Audiobookshelf](https://www.audiobookshelf.org) scan a book library as soon as it adds, replaces or removes a file in it.

`compose.yaml` has an Audiobookshelf service that starts only with its profile.

1. Create the folders before the first start. Docker creates a missing one as root, and then it cannot be written to: `mkdir -p ~/cevarr/downloads/{ebooks,audiobooks} ~/cevarr/audiobookshelf/{config,metadata}`.
2. Name `books` or `audiobookshelf` in `COMPOSE_PROFILES` in `.env` and run `docker compose up -d`.
3. Open http://localhost:13378 and create the root user, which is the first login.
4. Add two libraries of type Books, one for `/media/ebooks` and one for `/media/audiobooks`. Turn on "Audiobooks only" for the audio one.
5. Under Settings → API Keys, create a key for an active user. With an admin's key Cevarr can ask for a scan. Another user's key can do less, and Audiobookshelf then finds new files by itself.
6. In Cevarr, open Media servers, enter the address (`http://audiobookshelf` with `compose.yaml`) and the key, and save. The page names the book libraries it found and warns about a folder that is not a root folder in Cevarr.

The two library folders are mounted read-only, so uploading and deleting files in Audiobookshelf does not work there. Think twice before removing `:ro`: as its code reads, "merge to m4b" and "embed metadata" rewrite the file in place, which would damage a torrent that still seeds it through a hardlink.

## First-run flow

1. Start the server (`bun run dev` or `docker run`).
2. Open `/setup`, create the admin username and password.
3. Log in at `/`. The password is changed under Settings → Account.
4. Add a TMDB API key under Settings → Metadata (get one from [themoviedb.org](https://www.themoviedb.org/)).
5. Add an indexer (Torznab/Newznab) and a download client (qBittorrent or SABnzbd) under Settings.
6. Add a root folder and a quality profile.
7. Add a movie or series via TMDB search, monitor it, and let search/grab/import run.

## Custom formats

A custom format is a set of conditions on a release: its source, resolution, group, audio language or any text in its name. Make them under Settings, Custom formats. A quality profile then gives a format a score, which decides between releases of the same quality, or sets it to Refuse. A refused release is never taken automatically; Search still offers it with Grab anyway.

Import from TRaSH Guides, on the same page, reads the JSON files of [TRaSH Guides](https://trash-guides.info/) and what Radarr and Sonarr export:

- Say whether the files were written for Radarr or Sonarr, as they number sources and languages differently.
- The profiles you choose get the default score of each format. One at -10000 or lower is refused.
- A format whose name exists already stays as it is, unless you ask to replace it.
- A format that looks at something a release name does not tell, such as the freeleech flag of an indexer, is left out, and the page says which and why.

Scores never outweigh the order of the qualities in a profile, which they can in Radarr and Sonarr.

## Several versions of one title

A movie or a series can be kept more than once, such as in 1080p for every device and in 4K for the television. Choose "Add version" on its page, name the version and give it a quality profile. Words that a release name must or must not have can narrow it further.

- Each version has its own files and downloads, and is searched for, upgraded and paused on its own. What the title has by itself is called Main. A title without further versions looks and works as before.
- A version of a series covers all its episodes. Which episodes are monitored counts for every version.
- The file names of a version end in its name: `Sintel (2010) - 2160p WEB-DL - 4K.mkv`. Jellyfin shows such files as one movie or episode with a choice of version. This was checked with Jellyfin 12.4.
- Files that are there already belong to a version when their names end like this. They are found by a library scan and when the version is added.
- Renaming a version renames its files. Removing one deletes its files and downloads, after a question that lists them.
- A release that one version has is not taken for another one as well.

Music and books have no versions.

## Coming from Radarr, Sonarr or Lidarr

Cevarr can take over the library of Radarr when the Movies module is on, that of Sonarr when TV or Anime is, and that of Lidarr when Music is: every title with its files, quality profile and what is monitored. The old app itself is only read, over its API.

1. Mount the files into Cevarr and add their folders as root folders. The paths may differ from those the old app uses.
2. Open Scan → Import its library, and enter the address of the old app and its API key (it shows the key under Settings → General). The key is used for this import and not stored.
3. The preview shows every title and what happens to it. Choose which root folder and which quality profile stands for each old one, or leave a folder out.
4. Import. The files stay where they are and keep their names. A report shows what was added and what was not, with the reason.

Turn the old app off before Cevarr takes over, or both look for the same titles. Cevarr looks for what is monitored and has no file. A title with a file that is not found at the new place is left out, so it is not downloaded again by mistake; solve the reason and import again. History, tags and custom formats do not come along.

A second Radarr or Sonarr, such as one for 4K, can come in after the first: enter a version name in its preview. Its files are then added as that version to the titles that are there already.

From Sonarr:

- Seasons and episodes are monitored as they are there. An episode that has aired and that Sonarr does not know is not monitored.
- Series of the type Anime go to the Anime library while that module is on, and to TV otherwise.
- Sonarr numbers episodes as TheTVDB does and Cevarr as TMDB does. They are matched by air date, then by number.
- Cevarr has no specials. Their files are listed with the series and set to hold no episode.

From Lidarr:

- Albums come in when they are monitored or have files. The others are in the catalogue of the artist, to add from there.
- An album with files keeps the release Lidarr has chosen, and each file the track Lidarr has it for. For an album without files, Cevarr chooses the release.
- When MusicBrainz is busy, Cevarr waits and tries the album again. What still fails is in the report; import again for it.
- New albums of an artist are followed where Lidarr monitors new albums. An artist without any album to take comes in only then.
- MusicBrainz answers one request a second, so an album takes about ten seconds. The import goes on when the page is closed.

## Files deleted outside Cevarr

Once an hour Cevarr looks whether the files of the library are still on disk. A title whose files are gone counts as missing again, with an entry in its history, and is searched for while it is monitored. Set it to unmonitored first when you delete files on purpose and do not want them back. Settings → Jobs runs the check at once.

When a root folder is missing or empty, or when all files in it are gone and they belong to more than one title, its disk is probably not mounted. Then nothing changes, and the dashboard names the folder.

## Health

`GET /health` returns `{ ok: true, db: true, version: "0.1.0" }` when the database is reachable. Use it for container healthchecks and load-balancer checks.

## API and calendar

Other programs can read Cevarr without an account, each with a key of its own. Both keys are off until an admin makes them under Settings → API and calendar. A key is shown once and only a fingerprint of it is stored: when it is lost, replace it, which ends the old one. Nothing can be changed through either.

### API

Send the key in the header `X-Api-Key`, or as `Authorization: Bearer <key>`. The answers are JSON:

```sh
curl -H "X-Api-Key: $KEY" http://localhost:3000/api/v1/status
```

- `/api/v1/status`: the version, what needs attention with the `area`, `name` and `state` of each, the space on the disks in bytes, and how many downloads are in the queue.
- `/api/v1/queue`: the downloads with their `title`, `status` (`grabbed`, `downloading`, `paused`, `failed` or `waitingForImport`), `percent` and `secondsLeft`. The time is as of the last look at the download client, and null when the client gives none. `lastKnown` is true while the client does not answer.
- `/api/v1/calendar`: the monitored episodes, movies and albums that come out in the next 30 days, each with a `state` (`onDisk`, `downloading`, `missing`, `upcoming` or `notMonitored`). `?from=2027-01-01&to=2027-02-01` chooses the days, at most 366 apart, and `all=true` adds what is not monitored.

File paths and the addresses of indexers and download clients are in none of them. A field can be added to version 1; one is not renamed or removed.

### Calendar address

Add the address in a calendar app as a subscription. It holds the monitored releases of the last 30 days and the year ahead, each as a whole-day entry that leads to its page in Cevarr. The app has to reach Cevarr: Google Calendar reads such addresses from the servers of Google, so one inside your own network does not work there. The key is part of the address, so a proxy in front of Cevarr may write it to its log.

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
- **Modules**: install-time optional feature areas. TV, anime, movies, music, books and subtitles; each declares routes, nav, jobs, events, and settings through a typed manifest.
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

Pages, styles and scripts leave Cevarr compressed with gzip, so the proxy does not have to do it.

Behind a proxy, set `CEVARR_TRUSTED_PROXIES` to its address or range, for example `127.0.0.1` or `172.18.0.0/16`. Without it, all visitors share the proxy's address, so five wrong passwords from anyone lock everybody out of the login for 15 minutes. With it, Cevarr reads the visitor's address from `X-Forwarded-For`, which the proxy must set. List only proxies: whoever is on the list can name any address. The log line `login failed` shows the address that was counted, so without the setting it shows the proxy's.

### Security

- Data dir is created with mode `0700`; the DB file is `0600`.
- Changing the password under Settings → Account logs out every other device; "Log out everywhere" there ends all sessions.
- Settings → Members creates accounts for other people. A member can ask for titles, see how those requests are doing and change the own password; every other page is refused. Disabling an account logs it out at once.
- With Jellyfin connected under Media servers, Settings → Members → Add from Jellyfin turns its users into members, one by one. They sign in with their name and password from Jellyfin. Cevarr passes the password to that server for the check and never stores it, so use `https` for the address when Jellyfin is on another network. Someone who is disabled or removed in Jellyfin cannot sign in again, but stays signed in here until you disable the member too. Setting a password for such a member replaces signing in with Jellyfin.
- What members ask for waits under Requests, with the number in the sidebar. Approving a title adds it to its library, monitored, and starts the search; a new album of an artist in the library takes the folder and the quality profile of that artist. A refusal can carry a reason, which the member sees. Settings → Members → Approve all adds what a member asks for without waiting for you.
- Settings → Notifications sends messages through ntfy, to a Discord channel, or as JSON to a webhook. Choose for each what it is about: a member's request, an import, a download that failed or needs you, and a client, an indexer or a folder that is out of reach. Several messages of one kind within ten seconds arrive as one. Nothing is sent until you enter an address.
- Members can hear on their phone that something they asked for is ready: once Settings → Notifications has an ntfy server, each can enter a topic of their own under Account. Their messages go to that server only, with its access token when there is one.
- Lost password: a member gets a new one from the admin, under Settings → Members. For the admin, run `docker compose exec cevarr ./cevarr reset-password`, or without Docker `bun run src/index.ts reset-password` with the same `CEVARR_DATA_DIR` as the server. It asks for a new password and ends all sessions of that account; Cevarr can keep running. It means the first admin, unless you add an account name after `reset-password`.
- The session cookie is `HttpOnly`, `SameSite=Lax`, 30-day expiry.
- Five wrong passwords from one address (IPv6: one /64) block further tries from there for 15 minutes. Behind a proxy, see above.
- The keys for the API and the calendar address are stored as fingerprints only. Restoring a backup brings back the ones it was made with.
- Secrets live in SQLite and are masked in the UI; never log cookie values or session IDs.
- Passwords and API keys are stored in readable form in the database, and so in every backup. Keep backups private, and encrypt the copies you store elsewhere.

## License

Private.
