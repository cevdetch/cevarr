<div align="center">

<img src="public/img/icon.svg" width="72" height="72" alt="">

# Cevarr

**Movies, series, anime, music and books, in one self-hosted app.**

[![CI](https://github.com/cevdetch/cevarr/actions/workflows/ci.yml/badge.svg)](https://github.com/cevdetch/cevarr/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-f2a93b)](https://github.com/cevdetch/cevarr/blob/main/LICENSE)

[Quick start](#quick-start) · [Features](#features) · [Documentation](#documentation) · [Contributing](#contributing)

</div>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/movies-light.webp">
  <img src="docs/images/movies-dark.webp" alt="The movie library in Cevarr: a grid of posters with the state of each title">
</picture>

Cevarr keeps a media library complete. You say what you want, and it searches your indexers, hands the best release to your download client, files the result under the right name, and replaces it when a better one comes out.

It does the work of Radarr, Sonarr, Lidarr, Readarr and Bazarr, and of a request app beside them, for one household. There is one queue, one history, one calendar and one place for settings, instead of one of each per app.

## Why one app

- **One process, one file.** A single server and a single SQLite database. No separate database, no message broker, nothing to keep in step.
- **Only what you use.** Choose the modules you want. One that is off has no pages, no jobs and no settings.
- **Light.** Pages are rendered on the server and need no client framework. With a small library, the container uses about 25 MB of memory.
- **Easy to move to.** Cevarr reads the library of [Radarr, Sonarr or Lidarr](docs/migrate.md) over its API and leaves the files where they are.
- **No telemetry.** Cevarr talks to the services you connect and to the catalogues it reads, and to nobody else.

## Features

|                   |                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Libraries**     | Movies, series, anime, music albums, ebooks and audiobooks                                                               |
| **Search**        | Torznab and Newznab indexers, taken over from Jackett or Prowlarr and checked for new ones every day                     |
| **Downloads**     | qBittorrent and SABnzbd, alone or together, with stalled torrents replaced by another release                            |
| **Quality**       | Profiles with a cutoff, custom formats, import of TRaSH formats, and several versions of one title, such as 1080p and 4K |
| **Files**         | Hardlinks, renaming, library scan, and a recycle folder for what gets replaced                                           |
| **Subtitles**     | OpenSubtitles, Gestdown and Subf2m                                                                                       |
| **Media servers** | Jellyfin, Emby, Plex, Navidrome and Audiobookshelf learn about new files                                                 |
| **Household**     | Members ask for titles and you approve them; they can sign in with their Jellyfin account                                |
| **Notifications** | ntfy, Discord or a webhook                                                                                               |
| **Upkeep**        | Daily backups with restore in the browser, a read-only API and a calendar address                                        |

<table>
  <tr>
    <td width="50%"><img src="docs/images/series.webp" alt="A series page with its seasons and episodes"></td>
    <td width="50%"><img src="docs/images/queue.webp" alt="The queue with running downloads and their progress"></td>
  </tr>
  <tr>
    <td align="center">Every season and episode</td>
    <td align="center">One queue for all downloads</td>
  </tr>
</table>

<table>
  <tr>
    <td width="60%"><img src="docs/images/movie.webp" alt="The page of the film Metropolis with its poster, its file and its history"></td>
    <td width="20%"><img src="docs/images/phone-movies.webp" alt="The movie library on a phone"></td>
    <td width="20%"><img src="docs/images/phone-movie.webp" alt="The page of the film Sintel on a phone"></td>
  </tr>
  <tr>
    <td align="center">Each title with its files and history</td>
    <td align="center" colspan="2">Installs on a phone like an app</td>
  </tr>
</table>

## Quick start

You need Docker with Compose, and a free [TMDB API key](https://www.themoviedb.org/settings/api) for movies and series.

```sh
git clone https://github.com/cevdetch/cevarr.git
cd cevarr

# Folders first: Docker would create them as root
mkdir -p ~/cevarr/{data,navidrome,audiobookshelf/{config,metadata}}
mkdir -p ~/cevarr/downloads/{movies,tv,anime,music,albums,ebooks,audiobooks}
ln -sfn downloads/movies ~/cevarr/movies
ln -sfn downloads/tv ~/cevarr/tv

# One line says what the stack is for
echo 'COMPOSE_PROFILES=movies,tv,subtitles,jackett,jellyfin' >> .env
docker compose up -d --build
```

Open http://localhost:3000/setup and create the admin account. That line starts Cevarr with qBittorrent, Jackett and Jellyfin beside it. [Installation](docs/install.md) has lines for other combinations, the first steps after setup, and how to run Cevarr with services you have already.

## Documentation

- [Installation](docs/install.md): Docker Compose, Docker alone, from source, on a phone
- [Coming from Radarr, Sonarr or Lidarr](docs/migrate.md)
- [Downloads and indexers](docs/downloads.md): Jackett, Prowlarr, SABnzbd, sites behind Cloudflare
- [Libraries](docs/libraries.md): music, books, custom formats, several versions
- [Subtitles](docs/subtitles.md)
- [Media servers](docs/media-servers.md): Jellyfin, Emby, Plex, Navidrome, Audiobookshelf
- [Configuration](docs/configuration.md): variables, config file, reverse proxy, health check
- [Backup and restore](docs/backup.md)
- [API and calendar](docs/api.md)
- [Security and accounts](docs/security.md)

## Status

Cevarr is in beta. It runs a real household library, and it is young: read the release notes before an update, and keep a copy of the backups somewhere else.

Not there yet:

- Download clients other than qBittorrent and SABnzbd
- Lists that add titles by themselves, such as Trakt
- Specials of a series
- Languages other than English for the interface

Something else missing? [Open an issue](https://github.com/cevdetch/cevarr/issues).

## Security

Cevarr is made for a home network or a VPN. Put it behind a reverse proxy with HTTPS before it is reachable from outside; [Security and accounts](docs/security.md) says how accounts, passwords and keys are handled. Please report a vulnerability [in private](https://github.com/cevdetch/cevarr/security/policy) and not in an issue.

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](https://github.com/cevdetch/cevarr/blob/main/CONTRIBUTING.md) explains how to begin.

Cevarr is TypeScript on [Bun](https://bun.com) with [Elysia](https://elysiajs.com), HTML from [Kita](https://github.com/kitajs/html) and SQLite.

```sh
bun install
bun run dev     # http://127.0.0.1:3000, restarts on changes
bun run verify  # tests, types, lint, format and unused code
```

## Credits

Metadata and artwork of movies and series, also in the pictures above, come from [TMDB](https://www.themoviedb.org/). This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB. See the [TMDB terms of use](https://www.themoviedb.org/api-terms-of-use).

With a TheTVDB key, episode numbers are provided by [TheTVDB](https://thetvdb.com/). Please consider adding missing information or [subscribing](https://thetvdb.com/subscribe). It needs an [API key](https://thetvdb.com/api-information) and the PIN of a subscription.

Subtitles provided by [OpenSubtitles.com](https://opensubtitles.com), for those who sign in with an account there.

Music data comes from [MusicBrainz](https://musicbrainz.org/), book data from [Open Library](https://openlibrary.org/) and [Inventaire](https://inventaire.io/).

Cevarr contains no media and no indexers, and links to none. What you connect to it, and whether you may download it, is up to you.

## License

Copyright © 2026 Cevdet Haran.

Cevarr is free software under the [GNU AGPL](https://github.com/cevdetch/cevarr/blob/main/LICENSE), version 3 or later. You may use, change and share Cevarr. Whoever runs a changed version for others has to offer them its source.
