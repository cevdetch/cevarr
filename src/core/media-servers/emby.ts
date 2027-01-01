import { mediaBrowserAdapter } from "./media-browser";

/**
 * Emby also takes changed paths, at /Library/Media/Updated, but waits over a minute
 * before it looks and drops a path it does not know without a word (seen with 4.10.3).
 */
export const emby = mediaBrowserAdapter({
  id: "emby",
  name: "Emby",
  exampleAddress: "http://emby:8096",
  keyHint: "Create one in Emby in the server menu, under Advanced → Api Keys.",
  authorization: (apiKey) => ({ "X-Emby-Token": apiKey }),
  watched: {
    usersEndpoint: "users-query",
    itemsPath: (accountId, query) => {
      query.set("Fields", "Path,MediaSources,AlternateMediaSources,UserDataLastPlayedDate");
      query.set("EnableTotalRecordCount", "true");
      return `/Users/${encodeURIComponent(accountId)}/Items?${query.toString()}`;
    },
  },
});
