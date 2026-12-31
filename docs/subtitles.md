# Subtitles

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

## Settings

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

## What is sent to OpenSubtitles

A search sends the title's TMDB id, the season and episode numbers of an episode, the wanted languages, and a hash of the video file. A title without a TMDB id is searched by the hash and the languages alone, and only exact-file matches are taken. Signing in sends the account, and requests carry Cevarr's name, version and application key.

## What is sent to Gestdown

A search for an episode sends the series' TVDB id, the season and episode numbers, and the wanted languages; a download sends the subtitle's id. Requests carry Cevarr's name and version. Movies are not searched there.

## What is sent to Subf2m

A search sends the title, the year, the season of an episode, and the wanted languages, as part of page addresses; a download sends the subtitle's address. Requests carry Cevarr's name and version. A title without an IMDb id is not searched there.
