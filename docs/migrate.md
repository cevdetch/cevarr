# Coming from Radarr, Sonarr or Lidarr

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
