/**
 * COMPOSE_PROFILES, the one line that says what a Compose stack is for: modules, and
 * the services beside Cevarr. The profiles in compose.yaml follow the same rules.
 */

/** Services that come with a module, as nothing else in the Compose file does their work. */
const COMES_WITH: ReadonlyMap<string, readonly string[]> = new Map([
  ["qbittorrent", ["movies", "tv", "anime", "music", "books"]],
  ["audiobookshelf", ["books"]],
]);

/** What each media server shows of Cevarr's modules. */
const SHOWS: ReadonlyMap<string, readonly string[]> = new Map([
  ["jellyfin", ["movies", "tv", "anime", "music"]],
  ["emby", ["movies", "tv", "anime", "music"]],
  ["plex", ["movies", "tv", "anime", "music"]],
  ["navidrome", ["music"]],
  ["audiobookshelf", ["books"]],
]);

const INDEXER_SERVICES: readonly string[] = ["jackett", "prowlarr"];

function overlaps(some: readonly string[], others: readonly string[]): boolean {
  return some.some((value) => others.includes(value));
}

/** Null when Cevarr was not started by the Compose file. */
export function readProfiles(value: string | undefined): readonly string[] | null {
  if (value === undefined) {
    return null;
  }
  const names = value.split(",").map((name) => name.trim());
  return [...new Set(names)].filter((name) => name !== "");
}

/** Whether a stack with these profiles has the service. */
export function composeStarts(profiles: readonly string[], service: string): boolean {
  return profiles.includes("*") || profiles.includes(service) || overlaps(COMES_WITH.get(service) ?? [], profiles);
}

/** Whether a media server shows anything of these modules. */
export function showsModules(serverId: string, modules: readonly string[]): boolean {
  return overlaps(SHOWS.get(serverId) ?? modules, modules);
}

function showsModule(service: string, module: string): boolean {
  return SHOWS.get(service)?.includes(module) === true;
}

/** The media servers in the profiles that show nothing of the modules. */
export function idleServers(modules: readonly string[], profiles: readonly string[]): readonly string[] {
  return profiles.filter((name) => SHOWS.has(name) && !showsModules(name, modules));
}

/**
 * The profiles for these modules: what is named already and still of use, and a
 * service where one is needed and none is named.
 */
export function profilesFor(modules: readonly string[], named: readonly string[]): readonly string[] {
  const idle = idleServers(modules, named);
  const services = named.filter(
    (name) => !modules.includes(name) && !idle.includes(name) && !composeStarts(modules, name),
  );
  if (composeStarts(modules, "qbittorrent") && !overlaps(INDEXER_SERVICES, services)) {
    services.push("jackett");
  }
  const lacksServer = (module: string): boolean =>
    modules.includes(module) && !services.some((name) => showsModule(name, module));
  if (["movies", "tv", "anime"].some((module) => lacksServer(module))) {
    services.push("jellyfin");
  }
  if (lacksServer("music")) {
    services.push("navidrome");
  }
  return [...modules, ...services];
}
