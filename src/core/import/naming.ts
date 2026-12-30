import path from "node:path";
import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { ItemRow } from "../library/repository";

const ILLEGAL_WINDOWS_CHARS = /[<>:"|?*]/gu;
const ILLEGAL_RESERVED_NAMES = /^(?<reserved>CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.(?<ext>.*))?$/iu;
const PATH_SEPARATORS = /[/\\]/gu;
const TRAILING_DOTS_OR_SPACES = /[. ]+$/u;
const MULTI_SPACE = /\s+/gu;

interface NamingOptions {
  readonly item: ItemRow;
  readonly module: LibraryModule;
  readonly season?: { readonly seasonNumber: number } | null;
  readonly episode?: {
    readonly episodeNumber: number;
    /** Set when one file holds a run of episodes, from episodeNumber on. */
    readonly lastEpisodeNumber?: number;
    readonly title: string;
  } | null;
  readonly quality: string | null;
  readonly extension: string;
  readonly template?: string | null;
  /** Further names a template may use. */
  readonly extra?: Readonly<Record<string, string | number | null>>;
}

function sanitizeComponent(component: string): string {
  let sanitized = component
    .replaceAll(PATH_SEPARATORS, "-")
    .replaceAll(ILLEGAL_WINDOWS_CHARS, "")
    .replaceAll(MULTI_SPACE, " ")
    .trim();

  sanitized = sanitized.replace(TRAILING_DOTS_OR_SPACES, "");

  if (ILLEGAL_RESERVED_NAMES.test(sanitized)) {
    sanitized = `_${sanitized}`;
  }

  if (sanitized === "" || sanitized === "." || sanitized === "..") {
    sanitized = "untitled";
  }

  return sanitized;
}

function formatToken(name: string, context: Record<string, string | number | null | undefined>): string {
  const [tokenName = "", widthRaw] = name.split(":");
  const value = context[tokenName];
  if (value === null || value === undefined) {
    return "";
  }

  // Support padding via name:width such as seasonNumber:2.
  const width = widthRaw === undefined ? undefined : Number(widthRaw);

  let text = String(value);
  if (width !== undefined && Number.isInteger(width) && width > 0) {
    text = text.padStart(width, "0");
  }

  return sanitizeComponent(text);
}

export function renderName(options: NamingOptions): string {
  const { item, module, season, episode, quality, extension, template: customTemplate } = options;
  const template: string =
    customTemplate === null || customTemplate === undefined || customTemplate === ""
      ? libraryFor(module).namingTemplate
      : customTemplate;

  const title = sanitizeComponent(item.title);
  const year = item.year === null ? "" : String(item.year);
  const qualityText = quality === null || quality === "" ? "unknown" : quality;

  let seasonNumber = 0;
  let episodeNumber = 0;
  let episodeTitle = "";
  let lastEpisodeNumber: number | null = null;

  if (season !== undefined && season !== null) {
    ({ seasonNumber } = season);
  }
  if (episode !== undefined && episode !== null) {
    const { episodeNumber: num, title: epTitle } = episode;
    episodeNumber = num;
    lastEpisodeNumber = episode.lastEpisodeNumber ?? null;
    episodeTitle = sanitizeComponent(epTitle);
  }

  const context: Record<string, string | number | null | undefined> = {
    title,
    year,
    quality: qualityText,
    ext: extension,
    series: title,
    seasonNumber,
    episodeNumber,
    episodeTitle,
    ...options.extra,
  };

  return template.replaceAll(/\{\{(?<token>[^{}]+)\}\}/gu, (_match, token: string) => {
    const name = token.trim();
    const text = formatToken(name, context);
    // A run of episodes reads 01-E02.
    return lastEpisodeNumber !== null && name.split(":")[0] === "episodeNumber"
      ? `${text}-E${formatToken(name, { ...context, episodeNumber: lastEpisodeNumber })}`
      : text;
  });
}

/** The name with that of a further version at its end, where media servers look for it. */
export function withVersion(relativeName: string, version: string | null): string {
  if (version === null) {
    return relativeName;
  }
  const extension = path.extname(relativeName);
  const stem = relativeName.slice(0, relativeName.length - extension.length);
  return `${stem} - ${sanitizeComponent(version)}${extension}`;
}

export function buildDestinationPath(rootFolder: string, relativeName: string): string {
  return rootFolder.endsWith("/") ? `${rootFolder}${relativeName}` : `${rootFolder}/${relativeName}`;
}

export { sanitizeComponent };

/** File systems allow 255 bytes for a name; a temporary name adds about 50. */
const LONGEST_NAME = 160;

/** A name cut to what still fits once an extension and a temporary suffix are added. */
export function clipName(name: string): string {
  let clipped = "";
  for (const letter of name) {
    if (Buffer.byteLength(clipped + letter) > LONGEST_NAME) {
      return clipped.trimEnd();
    }
    clipped += letter;
  }
  return clipped;
}
