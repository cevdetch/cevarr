import { mediaBrowserAdapter } from "./media-browser";

export const jellyfin = mediaBrowserAdapter({
  id: "jellyfin",
  name: "Jellyfin",
  exampleAddress: "http://jellyfin:8096",
  keyHint: "Create one in Jellyfin under Dashboard → API Keys.",
  authorization: (apiKey) => ({ Authorization: `MediaBrowser Token=${JSON.stringify(apiKey)}` }),
  watched: {
    usersEndpoint: "users",
    itemsPath: (accountId, query) => {
      query.set("userId", accountId);
      return `/Items?${query.toString()}`;
    },
  },
});
