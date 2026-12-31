# Downloads and indexers

Cevarr finds releases through indexers and hands them to qBittorrent, SABnzbd or both. [Installation](install.md#folders-and-qbittorrent) describes the folders and the setup of qBittorrent.

## Indexers, Jackett and Prowlarr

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

### Prowlarr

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

### Sites behind Cloudflare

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

## SABnzbd and usenet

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
