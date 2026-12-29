import type { RequestQueue, RunOptions } from "./request-queue";

const BASE_URL = "https://musicbrainz.org/ws/2";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 4;
/**
 * All users of MusicBrainz share one limit, and at busy times it turns away every other request with
 * "again in a second". Each try is a new chance then, so more tries help and longer waits do not.
 */
const MAX_SHORT_RETRIES = 12;
const SHORT_WAIT_MS = 2000;
const BACKOFF_MS = 1000;
const MAX_WAIT_MS = 60_000;
const PAGE_SIZE = 100;
const RETRY_STATUSES = new Set([429, 503, 504]);
const VIDEO_FORMAT = /^(?:dvd$|dvd-video|blu-ray|hd-dvd|s?vcd|vhs|betamax|laserdisc|umd)|dvd[- ](?:video )?side/iu;

export class MusicBrainzError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = "MusicBrainzError";
    this.status = status;
  }
}

export interface ArtistHit {
  readonly id: string;
  readonly name: string;
  readonly sortName: string;
  readonly disambiguation: string;
  readonly type: string | null;
  readonly country: string | null;
  readonly area: string | null;
  readonly activeFrom: string | null;
  readonly activeTo: string | null;
  readonly score: number;
}

export interface Artist {
  readonly id: string;
  readonly name: string;
  readonly sortName: string;
  readonly disambiguation: string;
  readonly type: string | null;
  readonly country: string | null;
  readonly aliases: string[];
}

export interface ReleaseGroup {
  readonly id: string;
  readonly title: string;
  readonly disambiguation: string;
  readonly primaryType: string | null;
  readonly secondaryTypes: string[];
  readonly firstReleaseDate: string | null;
}

export interface ReleaseGroupDetails extends ReleaseGroup {
  readonly artistCredit: string;
  readonly artists: { readonly id: string; readonly name: string }[];
}

export interface Medium {
  readonly position: number;
  readonly format: string | null;
  readonly trackCount: number;
}

export interface Edition {
  readonly id: string;
  readonly title: string;
  readonly disambiguation: string;
  readonly status: string | null;
  readonly date: string | null;
  readonly country: string | null;
  readonly barcode: string | null;
  readonly media: Medium[];
}

export interface Track {
  readonly disc: number;
  readonly position: number;
  readonly title: string;
  readonly artistCredit: string;
  readonly lengthMs: number | null;
  readonly recordingId: string;
  readonly trackId: string;
}

export interface EditionDetails extends Edition {
  readonly artistCredit: string;
  readonly tracks: Track[];
}

export interface MusicBrainzClient {
  readonly searchArtists: (query: string, options?: RunOptions) => Promise<ArtistHit[]>;
  readonly getArtist: (id: string, options?: RunOptions) => Promise<Artist>;
  readonly listReleaseGroups: (artistId: string, options?: RunOptions) => Promise<ReleaseGroup[]>;
  /** Albums by title, and by the artist when that is known; the best fitting first. */
  readonly searchReleaseGroups: (
    wanted: { readonly title: string; readonly artist: string | null },
    options?: RunOptions,
  ) => Promise<ReleaseGroupDetails[]>;
  /** Albums and EPs by title, by artist or by both; the studio albums of an artist of this name lead. */
  readonly searchAlbums: (words: string, options?: RunOptions) => Promise<ReleaseGroupDetails[]>;
  readonly getReleaseGroup: (id: string, options?: RunOptions) => Promise<ReleaseGroupDetails>;
  readonly listEditions: (releaseGroupId: string, options?: RunOptions) => Promise<Edition[]>;
  readonly getEdition: (id: string, options?: RunOptions) => Promise<EditionDetails>;
}

export interface MusicBrainzClientOptions {
  readonly userAgent: () => string;
  readonly queue: RequestQueue;
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly baseUrl?: string;
}

type Payload = Readonly<Record<string, unknown>>;

function unreadable(): MusicBrainzError {
  return new MusicBrainzError(502, "MusicBrainz sent an answer that could not be read.");
}

function isObject(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Payload {
  if (!isObject(value)) {
    throw unreadable();
  }
  return value;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw unreadable();
  }
  return value;
}

function optionalList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw unreadable();
  }
  return value;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** MusicBrainz sends an empty string for some unknown values. */
function optionalString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function requiredNumber(value: unknown): number {
  if (typeof value !== "number") {
    throw unreadable();
  }
  return value;
}

function readArtist(value: unknown): Artist {
  const item = asObject(value);
  return {
    id: requiredString(item.id),
    name: requiredString(item.name),
    sortName: text(item["sort-name"]),
    disambiguation: text(item.disambiguation),
    type: optionalString(item.type),
    country: optionalString(item.country),
    aliases: optionalList(item.aliases).map((alias) => requiredString(asObject(alias).name)),
  };
}

function readArtistHit(value: unknown): ArtistHit {
  const item = asObject(value);
  const area = isObject(item.area) ? item.area : {};
  const span = isObject(item["life-span"]) ? item["life-span"] : {};
  const { aliases: _aliases, ...artist } = readArtist({ ...item, aliases: [] });
  return {
    ...artist,
    area: optionalString(area.name),
    activeFrom: optionalString(span.begin),
    activeTo: optionalString(span.end),
    score: typeof item.score === "number" ? item.score : 0,
  };
}

function readReleaseGroup(value: unknown): ReleaseGroup {
  const item = asObject(value);
  return {
    id: requiredString(item.id),
    title: requiredString(item.title),
    disambiguation: text(item.disambiguation),
    primaryType: optionalString(item["primary-type"]),
    secondaryTypes: optionalList(item["secondary-types"]).map((type) => requiredString(type)),
    firstReleaseDate: optionalString(item["first-release-date"]),
  };
}

function joinCredit(value: unknown): string {
  const parts = list(value).map((entry) => {
    const credit = asObject(entry);
    return requiredString(credit.name) + text(credit.joinphrase);
  });
  return parts.join("");
}

function readCreditedArtist(value: unknown): { id: string; name: string } {
  const artist = asObject(asObject(value).artist);
  return { id: requiredString(artist.id), name: requiredString(artist.name) };
}

function readReleaseGroupDetails(value: unknown): ReleaseGroupDetails {
  const item = asObject(value);
  const credit = list(item["artist-credit"]);
  return {
    ...readReleaseGroup(item),
    artistCredit: joinCredit(credit),
    artists: credit.map((entry) => readCreditedArtist(entry)),
  };
}

function readMedium(value: unknown): Medium {
  const item = asObject(value);
  return {
    position: requiredNumber(item.position),
    format: optionalString(item.format),
    trackCount: requiredNumber(item["track-count"]),
  };
}

function readEdition(value: unknown): Edition {
  const item = asObject(value);
  return {
    id: requiredString(item.id),
    title: requiredString(item.title),
    disambiguation: text(item.disambiguation),
    status: optionalString(item.status),
    date: optionalString(item.date),
    country: optionalString(item.country),
    barcode: optionalString(item.barcode),
    media: optionalList(item.media).map((medium) => readMedium(medium)),
  };
}

/** Whether a medium only repeats another layer of the same SACD. */
function isRepeatedLayer(medium: Medium, media: readonly Medium[]): boolean {
  const format = medium.format ?? "";
  if (!format.includes("SACD layer")) {
    return false;
  }
  return media.some((other) => {
    if (other.trackCount !== medium.trackCount) {
      return false;
    }
    const otherFormat = other.format ?? "";
    return otherFormat.includes("CD layer") || (format.includes("multichannel") && otherFormat.includes("2 channels"));
  });
}

function isAudioMedium(medium: Medium, media: readonly Medium[]): boolean {
  return !VIDEO_FORMAT.test(medium.format ?? "") && !isRepeatedLayer(medium, media);
}

function readTrack(value: unknown, disc: number): Track | null {
  const item = asObject(value);
  const recording = asObject(item.recording);
  if (recording.video === true) {
    return null;
  }
  const length = item.length ?? recording.length;
  return {
    disc,
    position: requiredNumber(item.position),
    title: requiredString(item.title),
    artistCredit: joinCredit(item["artist-credit"] ?? recording["artist-credit"]),
    lengthMs: typeof length === "number" ? length : null,
    recordingId: requiredString(recording.id),
    trackId: requiredString(item.id),
  };
}

function readEditionDetails(value: unknown): EditionDetails {
  const item = asObject(value);
  const edition = readEdition(item);
  const tracks: Track[] = [];
  // Data tracks come in a list of their own, "data-tracks", which is not read.
  for (const entry of list(item.media)) {
    const medium = readMedium(entry);
    if (!isAudioMedium(medium, edition.media)) {
      continue;
    }
    for (const raw of optionalList(asObject(entry).tracks)) {
      const track = readTrack(raw, medium.position);
      if (track !== null) {
        tracks.push(track);
      }
    }
  }
  return { ...edition, artistCredit: joinCredit(item["artist-credit"]), tracks };
}

/** Whether words were cut from the songs; the track list does not tell. */
export function isCensored(edition: Edition): boolean {
  return /\b(?:clean|censored|edited)\b/iu.test(edition.disambiguation);
}

interface Candidate {
  readonly edition: Edition;
  readonly trackCount: number;
  readonly formatRank: number;
  readonly date: string;
}

function audioMedia(edition: Edition): Medium[] {
  return edition.media.filter((medium) => isAudioMedium(medium, edition.media));
}

/** Tracks on the audio discs; a bonus DVD does not count. */
export function audioTrackCount(edition: Edition): number {
  let count = 0;
  for (const medium of audioMedia(edition)) {
    count += medium.trackCount;
  }
  return count;
}

function toCandidate(edition: Edition): Candidate {
  const audio = audioMedia(edition);
  const trackCount = audioTrackCount(edition);
  let formatRank = 2;
  if (audio.every((medium) => medium.format === "Digital Media")) {
    formatRank = 0;
  } else if (audio.some((medium) => medium.format?.includes("CD") === true)) {
    formatRank = 1;
  }
  // A missing month or day sorts after a known one, an unknown date after all.
  const date = edition.date === null ? "9999" : `${edition.date}${"-99-99".slice(edition.date.length - 4)}`;
  return { edition, trackCount, formatRank, date };
}

/**
 * The official edition with the most common number of audio tracks, so that a
 * deluxe one is not taken by default; then an uncut one, digital before CD, and the
 * earliest.
 */
export function chooseEdition(editions: readonly Edition[]): Edition | null {
  const candidates = editions
    .filter((edition) => edition.status === "Official")
    .map((edition) => toCandidate(edition))
    .filter((candidate) => candidate.trackCount > 0);
  const frequency = new Map<number, number>();
  for (const { trackCount } of candidates) {
    frequency.set(trackCount, (frequency.get(trackCount) ?? 0) + 1);
  }
  // Between equally common counts the shorter one wins.
  const [common] = [...frequency].toSorted(([countA, timesA], [countB, timesB]) => timesB - timesA || countA - countB);
  const [best] = candidates
    .filter((candidate) => candidate.trackCount === common?.[0])
    .toSorted(
      (a, b) =>
        Number(isCensored(a.edition)) - Number(isCensored(b.edition)) ||
        a.formatRank - b.formatRank ||
        a.date.localeCompare(b.date),
    );
  return best?.edition ?? null;
}

function escapeQuery(query: string): string {
  // Lower case keeps AND, OR and NOT from being read as operators.
  return query.toLowerCase().replaceAll(/[+\-&|!(){}[\]^"~*?:\\/]/gu, String.raw`\$&`);
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is already gone.
  }
}

type Attempt =
  | { readonly done: true; readonly body: string }
  | { readonly done: false; readonly error: MusicBrainzError; readonly retryAfterMs: number };

function failureMessage(status: number): string {
  if (status === 404) {
    return "MusicBrainz does not know this entry.";
  }
  if (RETRY_STATUSES.has(status)) {
    return "MusicBrainz is busy. Try again in a moment.";
  }
  return `MusicBrainz refused the request with status ${status}.`;
}

export function createMusicBrainzClient(options: MusicBrainzClientOptions): MusicBrainzClient {
  const { userAgent, queue } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const sleep =
    options.sleep ??
    (async (ms: number): Promise<void> => {
      await Bun.sleep(ms);
    });
  const baseUrl = options.baseUrl ?? BASE_URL;

  async function attempt(url: string): Promise<Attempt> {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": userAgent() },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        return { done: true, body: await response.text() };
      }
      await discard(response);
      const error = new MusicBrainzError(response.status, failureMessage(response.status));
      if (!RETRY_STATUSES.has(response.status)) {
        throw error;
      }
      const seconds = Number(response.headers.get("retry-after") ?? "0");
      return { done: false, error, retryAfterMs: Number.isFinite(seconds) ? seconds * 1000 : 0 };
    } catch (error) {
      if (error instanceof MusicBrainzError) {
        throw error;
      }
      const unreachable = new MusicBrainzError(0, "MusicBrainz could not be reached.");
      return { done: false, error: unreachable, retryAfterMs: 0 };
    }
  }

  async function get(path: string, runOptions: RunOptions | undefined): Promise<Payload> {
    const url = `${baseUrl}${path}&fmt=json`;
    for (let retry = 0; ; retry++) {
      // eslint-disable-next-line no-await-in-loop -- one attempt after the other
      const result = await queue.run(async (): Promise<Attempt> => {
        const outcome = await attempt(url);
        return outcome;
      }, runOptions);
      if (result.done) {
        try {
          return asObject(JSON.parse(result.body));
        } catch {
          throw unreadable();
        }
      }
      const asked = result.retryAfterMs;
      const isShort = asked > 0 && asked <= SHORT_WAIT_MS;
      if (retry >= (isShort ? MAX_SHORT_RETRIES : MAX_RETRIES)) {
        throw result.error;
      }
      // eslint-disable-next-line no-await-in-loop -- the wait before the next attempt
      await sleep(isShort ? asked : Math.min(MAX_WAIT_MS, Math.max(BACKOFF_MS * 2 ** retry, asked)));
    }
  }

  async function getAll(
    path: string,
    names: { readonly items: string; readonly count: string },
    runOptions: RunOptions | undefined,
  ): Promise<unknown[]> {
    const all: unknown[] = [];
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- each page starts where the last ended
      const payload = await get(`${path}&limit=${PAGE_SIZE}&offset=${all.length}`, runOptions);
      const page = list(payload[names.items]);
      all.push(...page);
      if (page.length === 0 || all.length >= requiredNumber(payload[names.count])) {
        return all;
      }
    }
  }

  return {
    searchArtists: async (query: string, runOptions?: RunOptions): Promise<ArtistHit[]> => {
      const trimmed = query.trim();
      if (trimmed === "") {
        return [];
      }
      const encoded = encodeURIComponent(escapeQuery(trimmed));
      const payload = await get(`/artist?query=${encoded}`, runOptions);
      return list(payload.artists).map((artist) => readArtistHit(artist));
    },

    getArtist: async (id: string, runOptions?: RunOptions): Promise<Artist> => {
      const payload = await get(`/artist/${encodeURIComponent(id)}?inc=aliases`, runOptions);
      return readArtist(payload);
    },

    listReleaseGroups: async (artistId: string, runOptions?: RunOptions): Promise<ReleaseGroup[]> => {
      const groups = await getAll(
        `/release-group?artist=${encodeURIComponent(artistId)}&release-group-status=website-default`,
        { items: "release-groups", count: "release-group-count" },
        runOptions,
      );
      return groups.map((group) => readReleaseGroup(group));
    },

    searchReleaseGroups: async ({ title, artist }, runOptions?: RunOptions): Promise<ReleaseGroupDetails[]> => {
      const parts = [`releasegroup:"${escapeQuery(title)}"`];
      if (artist !== null) {
        parts.push(`artist:"${escapeQuery(artist)}"`);
      }
      const payload = await get(`/release-group?query=${encodeURIComponent(parts.join(" AND "))}`, runOptions);
      return list(payload["release-groups"]).map((group) => readReleaseGroupDetails(group));
    },

    searchAlbums: async (words: string, runOptions?: RunOptions): Promise<ReleaseGroupDetails[]> => {
      const plain = escapeQuery(words);
      const matches = [
        `(artist:"${plain}" AND NOT secondarytype:*)^4`,
        `releasegroup:"${plain}"`,
        `(releasegroup:(${plain}) AND artist:(${plain}))`,
      ];
      const query = encodeURIComponent(`primarytype:(album OR ep) AND (${matches.join(" OR ")})`);
      const payload = await get(`/release-group?query=${query}&limit=${PAGE_SIZE}`, runOptions);
      return list(payload["release-groups"]).map((group) => readReleaseGroupDetails(group));
    },

    getReleaseGroup: async (id: string, runOptions?: RunOptions): Promise<ReleaseGroupDetails> => {
      const path = `/release-group/${encodeURIComponent(id)}?inc=artist-credits`;
      const payload = await get(path, runOptions);
      return readReleaseGroupDetails(payload);
    },

    listEditions: async (releaseGroupId: string, runOptions?: RunOptions): Promise<Edition[]> => {
      const releases = await getAll(
        `/release?release-group=${encodeURIComponent(releaseGroupId)}&inc=media`,
        { items: "releases", count: "release-count" },
        runOptions,
      );
      return releases.map((release) => readEdition(release));
    },

    getEdition: async (id: string, runOptions?: RunOptions): Promise<EditionDetails> => {
      const path = `/release/${encodeURIComponent(id)}?inc=recordings+artist-credits`;
      const payload = await get(path, runOptions);
      return readEditionDetails(payload);
    },
  };
}
