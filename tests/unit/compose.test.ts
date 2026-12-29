import { describe, expect, test } from "bun:test";
import path from "node:path";
import { composeStarts, idleServers, profilesFor, readProfiles, showsModules } from "../../src/core/compose";
import { MEDIA_SERVERS } from "../../src/core/media-servers/settings";
import { ALL_MODULES } from "../../src/modules";

const MODULE_IDS = ALL_MODULES.map(({ id }) => id);

/** The profiles of each service in compose.yaml. */
async function composeFile(): Promise<Map<string, readonly string[]>> {
  const text = await Bun.file(path.join(import.meta.dir, "../../compose.yaml")).text();
  const { services } = Bun.YAML.parse(text) as {
    services: Record<string, { profiles?: string[] }>;
  };
  return new Map(Object.entries(services).map(([name, { profiles }]) => [name, profiles ?? []]));
}

describe("the rules and compose.yaml", () => {
  test("start the same services for every module", async () => {
    const services = await composeFile();
    services.delete("cevarr");
    // It has no profile of its own and comes with the indexer services.
    services.delete("flaresolverr");

    for (const [service, profiles] of services) {
      expect(profiles).toContain(service);
      for (const id of MODULE_IDS) {
        expect([service, id, composeStarts([id], service)]).toEqual([service, id, profiles.includes(id)]);
      }
    }
  });

  test("know every service and media server", async () => {
    const services = await composeFile();

    for (const name of profilesFor(MODULE_IDS, [])) {
      expect(MODULE_IDS.includes(name) || services.has(name)).toBeTrue();
    }
    for (const { id } of MEDIA_SERVERS) {
      expect(services.has(id)).toBeTrue();
      expect(showsModules(id, [])).toBeFalse();
    }
  });
});

describe("readProfiles", () => {
  test("tells an empty list from no Compose at all", () => {
    const env: Record<string, string | undefined> = {};

    expect(readProfiles(env.COMPOSE_PROFILES)).toBeNull();
    expect(readProfiles("")).toEqual([]);
    expect(readProfiles(" music, navidrome,,music")).toEqual(["music", "navidrome"]);
  });
});

describe("composeStarts", () => {
  test("counts what a module brings, and the wildcard", () => {
    expect(composeStarts(["music"], "qbittorrent")).toBeTrue();
    expect(composeStarts(["music"], "audiobookshelf")).toBeFalse();
    expect(composeStarts(["subtitles"], "qbittorrent")).toBeFalse();
    expect(composeStarts(["*"], "plex")).toBeTrue();
  });
});

describe("profilesFor", () => {
  test.each([
    ["music", "", "music,jackett,navidrome"],
    ["books", "", "books,jackett"],
    ["anime", "", "anime,jackett,jellyfin"],
    ["movies,tv,subtitles", "", "movies,tv,subtitles,jackett,jellyfin"],
    ["movies", "sabnzbd,prowlarr,plex", "movies,sabnzbd,prowlarr,plex"],
    // One player for both is enough, and a choice is kept.
    ["movies,music", "", "movies,music,jackett,jellyfin"],
    ["movies,tv", "prowlarr,plex", "movies,tv,prowlarr,plex"],
    ["movies,music", "navidrome", "movies,music,navidrome,jackett,jellyfin"],
    // Audiobookshelf shows no music, and qBittorrent comes with it.
    ["music", "qbittorrent,jackett,audiobookshelf", "music,jackett,navidrome"],
    ["books", "qbittorrent,jackett,audiobookshelf", "books,jackett"],
  ])("%s with %p is %s", (modules, named, expected) => {
    expect(profilesFor(modules.split(","), readProfiles(named) ?? []).join(",")).toBe(expected);
  });
});

test("idleServers names media servers without a module", () => {
  expect(idleServers(["music"], ["jackett", "jellyfin", "audiobookshelf"])).toEqual(["audiobookshelf"]);
  expect(idleServers(["books"], ["books", "audiobookshelf"])).toEqual([]);
});
