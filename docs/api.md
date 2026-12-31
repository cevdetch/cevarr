# API and calendar

Other programs can read Cevarr without an account, each with a key of its own. Both keys are off until an admin makes them under Settings → API and calendar. A key is shown once and only a fingerprint of it is stored: when it is lost, replace it, which ends the old one. Nothing can be changed through either.

## API

Send the key in the header `X-Api-Key`, or as `Authorization: Bearer <key>`. The answers are JSON:

```sh
curl -H "X-Api-Key: $KEY" http://localhost:3000/api/v1/status
```

- `/api/v1/status`: the version, what needs attention with the `area`, `name` and `state` of each, the space on the disks in bytes, and how many downloads are in the queue.
- `/api/v1/queue`: the downloads with their `title`, `status` (`grabbed`, `downloading`, `paused`, `failed` or `waitingForImport`), `percent` and `secondsLeft`. The time is as of the last look at the download client, and null when the client gives none. `lastKnown` is true while the client does not answer.
- `/api/v1/calendar`: the monitored episodes, movies and albums that come out in the next 30 days, each with a `state` (`onDisk`, `downloading`, `missing`, `upcoming` or `notMonitored`). `?from=2027-01-01&to=2027-02-01` chooses the days, at most 366 apart, and `all=true` adds what is not monitored.

File paths and the addresses of indexers and download clients are in none of them. A field can be added to version 1; one is not renamed or removed.

## Calendar address

Add the address in a calendar app as a subscription. It holds the monitored releases of the last 30 days and the year ahead, each as a whole-day entry that leads to its page in Cevarr. The app has to reach Cevarr: Google Calendar reads such addresses from the servers of Google, so one inside your own network does not work there. The key is part of the address, so a proxy in front of Cevarr may write it to its log.
