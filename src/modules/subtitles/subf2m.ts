/* eslint-disable unicorn/number-literal-case -- the formatter writes hex digits in lower case */
import { namedEpisodes } from "../../core";
import type { Logger } from "../../core/logging";
import { createSourceHttp, readLimited } from "./http";
import { languageMeets } from "../../core/languages";
import { SubtitleProviderError } from "./provider";
import type { SubtitleDownload, SubtitleProvider, SubtitleSearchRequest } from "./provider";
import type { SubtitleCandidate } from "./types";
import { subtitleFromZip } from "./zip";

/**
 * Reads the site's pages. Their addresses are built from the title: the site's
 * robots.txt does not allow its title search.
 */

const PROVIDER = "subf2m";
const NAME = "Subf2m";
const BASE_URL = "https://subf2m.co";
const REQUEST_GAP_MS = 1000;
const SLUG_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_SLUGS = 500;
const FILE_ID =
  /^(?<path>[a-z0-9-]+\/[a-z_-]+\/\d+)(?:#s(?<season>\d{2,3})e(?<episode>\d{2,3}))?$/u;
const COMPLETE_SERIES = /\bcomplete[ ._-]+series\b/iu;

/** The language each of the site's language pages holds, by its name in the address. */
const LANGUAGES: Readonly<Record<string, string>> = {
  arabic: "ar",
  bengali: "bn",
  "brazillian-portuguese": "pt-br",
  bulgarian: "bg",
  catalan: "ca",
  "chinese-bg-code": "zh",
  croatian: "hr",
  czech: "cs",
  danish: "da",
  dutch: "nl",
  english: "en",
  estonian: "et",
  farsi_persian: "fa",
  finnish: "fi",
  french: "fr",
  german: "de",
  greek: "el",
  hebrew: "he",
  hungarian: "hu",
  icelandic: "is",
  indonesian: "id",
  italian: "it",
  japanese: "ja",
  korean: "ko",
  latvian: "lv",
  lithuanian: "lt",
  macedonian: "mk",
  malay: "ms",
  malayalam: "ml",
  norwegian: "no",
  polish: "pl",
  portuguese: "pt-pt",
  romanian: "ro",
  russian: "ru",
  serbian: "sr",
  slovak: "sk",
  slovenian: "sl",
  spanish: "es",
  swedish: "sv",
  thai: "th",
  turkish: "tr",
  urdu: "ur",
  vietnamese: "vi",
};

const ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "eleventh",
  "twelfth",
  "thirteenth",
  "fourteenth",
  "fifteenth",
  "sixteenth",
  "seventeenth",
  "eighteenth",
  "nineteenth",
  "twentieth",
];

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

export interface Subf2mClientOptions {
  readonly enabled: () => boolean;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetch?: typeof globalThis.fetch;
  readonly baseUrl?: string;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly allowLoopbackDownloads?: boolean;
}

interface Item {
  readonly releaseNames: string[];
  rating: string;
  link: string;
}

interface Page {
  readonly imdbId: string | null;
  readonly items: readonly Item[];
}

interface Slug {
  readonly found: boolean;
  readonly until: number;
}

type Episode = SubtitleSearchRequest["episode"];

function slugOf(text: string): string {
  return text
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("&", "and")
    .replaceAll(/['`‘’ʼ]/gu, "")
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");
}

/** The addresses a title may have, the likeliest first; none when it has none. */
function slugsOf({ title, year, episode }: SubtitleSearchRequest): string[] {
  const name = slugOf(title ?? "");
  if (name === "") {
    return [];
  }
  const dated = typeof year === "number" ? `${name}-${year}` : null;
  if (episode === null) {
    // The site often leaves out what follows a colon.
    const short = slugOf((title ?? "").split(":")[0] ?? "");
    const shortDated =
      dated !== null && short !== "" && short !== name ? [`${short}-${String(year)}`] : [];
    return dated === null ? [name] : [dated, name, ...shortDated];
  }
  const ordinal = ORDINALS[episode.season - 1];
  if (ordinal === undefined) {
    return [];
  }
  return [name, dated].flatMap((base) => (base === null ? [] : [`${base}-${ordinal}-season`]));
}

function decodeEntities(text: string): string {
  return text.replaceAll(/&(?<name>#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, name: string) => {
    if (!name.startsWith("#")) {
      return ENTITIES[name.toLowerCase()] ?? entity;
    }
    const code = Number(name[1]?.toLowerCase() === "x" ? `0x${name.slice(2)}` : name.slice(1));
    return code <= 0x10_ff_ff ? String.fromCodePoint(code) : entity;
  });
}

function parsePage(html: string): Page {
  let imdbId: string | null = null;
  const items: Item[] = [];
  new HTMLRewriter()
    .on("a.imdb", {
      element(link): void {
        imdbId ??=
          /\/title\/(?<id>tt\d+)\/?$/u.exec(link.getAttribute("href") ?? "")?.groups?.id ?? null;
      },
    })
    .on("li.item", {
      element(): void {
        items.push({ releaseNames: [], rating: "", link: "" });
      },
    })
    .on("li.item ul.scrolllist > li", {
      element(): void {
        items.at(-1)?.releaseNames.push("");
      },
      text(chunk): void {
        const names = items.at(-1)?.releaseNames;
        if (names !== undefined && names.length > 0) {
          names[names.length - 1] += chunk.text;
        }
      },
    })
    .on("li.item span.rate", {
      element(span): void {
        const item = items.at(-1);
        if (item !== undefined) {
          item.rating = span.getAttribute("class") ?? "";
        }
      },
    })
    .on("li.item a.download", {
      element(link): void {
        const item = items.at(-1);
        if (item !== undefined) {
          item.link = link.getAttribute("href") ?? "";
        }
      },
    })
    .transform(html);
  return { imdbId, items };
}

/** Whether a release name is for this episode, alone or as part of a pack. */
function covers(name: string, { season, episode }: NonNullable<Episode>): boolean {
  const named = namedEpisodes(name);
  if (named === null) {
    return COMPLETE_SERIES.test(name);
  }
  return (
    named.season === season && (named.episodes.length === 0 || named.episodes.includes(episode))
  );
}

function fileSuffix(episode: Episode): string {
  if (episode === null) {
    return "";
  }
  const [season, number] = [episode.season, episode.episode].map((part) =>
    String(part).padStart(2, "0"),
  );
  return `#s${season}e${number}`;
}

function candidateOf(
  item: Item,
  page: { readonly path: string; readonly language: string },
  episode: Episode,
): SubtitleCandidate | null {
  // Only a link to a subtitle of this very page is taken.
  const prefix = `/subtitles/${page.path}/`;
  const id = item.link.startsWith(prefix) ? item.link.slice(prefix.length) : "";
  if (!/^\d+$/u.test(id) || item.rating.split(/\s+/u).includes("bad")) {
    return null;
  }
  const names = item.releaseNames
    .map((name) => decodeEntities(name).replaceAll(/\s+/gu, " ").trim())
    .filter((name) => name !== "");
  const releaseNames = episode === null ? names : names.filter((name) => covers(name, episode));
  if (episode !== null && releaseNames.length === 0) {
    return null;
  }
  return {
    provider: PROVIDER,
    fileId: `${page.path}/${id}${fileSuffix(episode)}`,
    language: page.language,
    forced: releaseNames.some((name) => /\bforced\b/iu.test(name)),
    hearingImpaired: false,
    aiTranslated: false,
    machineTranslated: false,
    fileCount: 1,
    season: episode?.season ?? null,
    episode: episode?.episode ?? null,
    releaseName: releaseNames[0] ?? "",
    releaseNames,
    hashMatch: false,
    downloadCount: 0,
    url: null,
  };
}

// eslint-disable-next-line eslint/max-lines-per-function -- the requests share the client state
export function createSubf2mClient(options: Subf2mClientOptions): SubtitleProvider {
  const now = options.now ?? Date.now;
  const baseUrl = options.baseUrl ?? BASE_URL;
  const http = createSourceHttp({ ...options, name: NAME, requestGapMs: REQUEST_GAP_MS });
  const slugs = new Map<string, Slug>();

  function known(key: string): boolean | null {
    const slug = slugs.get(key);
    return slug !== undefined && slug.until > now() ? slug.found : null;
  }

  function remember(key: string, found: boolean): void {
    slugs.delete(key);
    slugs.set(key, { found, until: now() + SLUG_LIFETIME_MS });
    if (slugs.size > MAX_SLUGS) {
      slugs.delete(slugs.keys().next().value ?? key);
    }
  }

  /** The page under this path; null when the site has none. */
  async function getPage(path: string): Promise<Page | null> {
    const response = await http.get(new URL(`${baseUrl}/subtitles/${path}`), {
      accept: "text/html",
      inspect: (answer) => http.refusal(answer, true),
    });
    if (response === null) {
      return null;
    }
    let bytes: Uint8Array | null = null;
    try {
      bytes = await readLimited(response);
    } catch {
      // Broken off: reported below.
    }
    if (bytes === null) {
      throw new SubtitleProviderError("badResponse", `${NAME} sent an unreadable answer`);
    }
    return parsePage(new TextDecoder().decode(bytes));
  }

  /** The candidates of one slug; null when it is not this title's. */
  async function searchSlug(
    slug: string,
    languages: readonly (readonly [string, string])[],
    request: SubtitleSearchRequest,
  ): Promise<SubtitleCandidate[] | null> {
    const key = `${request.imdbId} ${slug}`;
    let isTitle = known(key) === true;
    const candidates: SubtitleCandidate[] = [];
    for (const [siteName, language] of languages) {
      const path = `${slug}/${siteName}`;
      const pageKey = `${request.imdbId} ${path}`;
      if (known(pageKey) === false) {
        continue;
      }
      // eslint-disable-next-line eslint/no-await-in-loop -- requests to one source go one at a time
      const page = await getPage(path);
      // Several titles share a name, so only the IMDb id says which one a page is for.
      if (page === null || page.imdbId !== request.imdbId) {
        // Only this language: the title may have a page in the next one.
        remember(pageKey, false);
        continue;
      }
      isTitle = true;
      remember(key, true);
      for (const item of page.items) {
        const candidate = candidateOf(item, { path, language }, request.episode);
        if (candidate !== null) {
          candidates.push(candidate);
        }
      }
    }
    return isTitle ? candidates : null;
  }

  async function search(request: SubtitleSearchRequest): Promise<SubtitleCandidate[] | null> {
    const languages = Object.entries(LANGUAGES).filter(([, code]) =>
      request.languages.some((wanted) => languageMeets(code, wanted.toLowerCase())),
    );
    const possible = slugsOf(request);
    if ((request.imdbId ?? null) === null || possible.length === 0 || languages.length === 0) {
      return null;
    }
    // An address already found for this title is the only one asked.
    const found = possible.find((slug) => known(`${request.imdbId} ${slug}`) === true);
    for (const slug of found === undefined ? possible : [found]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the next address only when this one is not it
      const candidates = await searchSlug(slug, languages, request);
      if (candidates !== null) {
        return candidates;
      }
    }
    return [];
  }

  async function download(fileId: string, sending?: () => void): Promise<SubtitleDownload> {
    const { path, season, episode } = FILE_ID.exec(fileId)?.groups ?? {};
    if (path === undefined) {
      throw new SubtitleProviderError("notFound", `Not a ${NAME} subtitle id`);
    }
    http.assertLinksOpen();
    const archive = await http.fetchFile(`${baseUrl}/subtitles/${path}/download`, {
      sending,
      inspect: http.refusal,
    });
    const wanted =
      season === undefined ? null : { season: Number(season), episode: Number(episode) };
    const subtitle = subtitleFromZip(archive, wanted);
    if (!subtitle.ok) {
      throw new SubtitleProviderError("refused", subtitle.reason);
    }
    return { bytes: subtitle.bytes, remaining: null, resetAt: null };
  }

  return {
    id: PROVIDER,
    name: NAME,
    enabled: options.enabled,
    state: http.state,
    search,
    download,
  };
}
