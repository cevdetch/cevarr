# Libraries

How Cevarr treats music and books, and what applies to every library. [Installation](install.md) has the folders for each.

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

To read and listen, see [Audiobookshelf](media-servers.md#audiobookshelf).

### What is sent to Open Library and Inventaire

Open Library receives the titles and author names you type, the ids of the books and authors looked up, and requests for their covers. Inventaire receives Open Library ids and, when those are unknown to it, a book's title. Requests carry Cevarr's name and version, and a contact only if you enter one in Settings → Metadata; it goes to both. Cevarr asks each at most once a second.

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

## Files deleted outside Cevarr

Once an hour Cevarr looks whether the files of the library are still on disk. A title whose files are gone counts as missing again, with an entry in its history, and is searched for while it is monitored. Set it to unmonitored first when you delete files on purpose and do not want them back. Settings → Jobs runs the check at once.

When a root folder is missing or empty, or when all files in it are gone and they belong to more than one title, its disk is probably not mounted. Then nothing changes, and the dashboard names the folder.
