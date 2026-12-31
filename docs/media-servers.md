# Media servers

Media servers lists the servers that show one of the active modules: Jellyfin, Emby and Plex for movies, series and music, Navidrome for music, Audiobookshelf for books. Each server has its own address, key and switch. Entering an address and a key, or signing in to Plex, switches it on; no restart is needed. A server that is switched off or not set up gets no requests, and its connection stays saved.

Changes within five seconds share one scan. When a server does not answer, Cevarr tries again after a minute, then less often, up to once an hour; what is waiting is lost when Cevarr restarts.

## Jellyfin and Emby

Cevarr has them scan a library as soon as it adds, replaces or removes a video or a subtitle in it, instead of after their own wait or next scheduled scan.

1. Create a key: in Jellyfin under Dashboard → API Keys, in the server menu of Emby under Advanced → Api Keys. Such a key gives full access to the server.
2. In Cevarr, open Media servers, enter the address (with `compose.yaml` that is `http://jellyfin:8096` or `http://emby:8096`) and the key, and save.

A file under a path that none of the libraries has makes the server scan all of them. A video that is already playing lists a new subtitle once it is started again.

## Plex

Cevarr has Plex scan the folder of a video, track or subtitle as soon as it adds, replaces or removes it.

1. In Cevarr, open Media servers and enter the address of Plex (`http://plex:32400` with `compose.yaml`).
2. Choose "Sign in with Plex" and sign in with the account that owns the server. Plex then sends the browser back to Cevarr.

Signing in is the only time Cevarr contacts plex.tv. The token it gets has no end date and is valid for the whole account; Cevarr sends it only to the address you entered. To end its access, remove Cevarr in Plex under Settings → Authorized Devices.

A file under a path that no Plex library has makes Plex scan all libraries.

## Navidrome

1. Sign in to Navidrome as an admin, open Players & API keys in the user menu and generate an API key for a player. Only the key of an admin may ask for a scan.
2. In Cevarr, enter the address and the key under Media servers.

Navidrome reads only what changed, in all its libraries at once. It ignores a request that comes during a scan, so Cevarr waits for the running one first. The API keys need a version of Navidrome that has them.

## Audiobookshelf

Cevarr has [Audiobookshelf](https://www.audiobookshelf.org) scan a book library as soon as it adds, replaces or removes a file in it.

`compose.yaml` has an Audiobookshelf service that starts only with its profile.

1. Create the folders before the first start. Docker creates a missing one as root, and then it cannot be written to: `mkdir -p ~/cevarr/downloads/{ebooks,audiobooks} ~/cevarr/audiobookshelf/{config,metadata}`.
2. Name `books` or `audiobookshelf` in `COMPOSE_PROFILES` in `.env` and run `docker compose up -d`.
3. Open http://localhost:13378 and create the root user, which is the first login.
4. Add two libraries of type Books, one for `/media/ebooks` and one for `/media/audiobooks`. Turn on "Audiobooks only" for the audio one.
5. Under Settings → API Keys, create a key for an active user. With an admin's key Cevarr can ask for a scan. Another user's key can do less, and Audiobookshelf then finds new files by itself.
6. In Cevarr, open Media servers, enter the address (`http://audiobookshelf` with `compose.yaml`) and the key, and save. The page names the book libraries it found and warns about a folder that is not a root folder in Cevarr.

The two library folders are mounted read-only, so uploading and deleting files in Audiobookshelf does not work there. Think twice before removing `:ro`: as its code reads, "merge to m4b" and "embed metadata" rewrite the file in place, which would damage a torrent that still seeds it through a hardlink.
