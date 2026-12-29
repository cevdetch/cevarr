import path from "node:path";
import { normalizeTitle, withoutLeadingTags } from "../../releases/matcher";
import type { FoundFile } from "./files";

export interface NamedTitle {
  readonly title: string;
  readonly year: number | null;
}

export interface FoundTitle extends NamedTitle {
  readonly files: readonly FoundFile[];
}

/** What a scan looks for in a library of videos. */
export type ScannedType = "movie" | "series";

/** Where a name goes on with an episode number or with what the video is like. */
const AFTER_TITLE =
  /(?<=[^\p{L}\p{N}])(?:S\d{1,3}(?:[ ._-]?E\d+)*|Seasons?[ ._-]*\d{1,3}|\d{1,2}x\d{2,3}|\d{3,4}[pi]|4k|uhd|blu-?ray|bd-?rip|br-?rip|web-?dl|web-?rip|hdtv|dvd-?rip|remux|[xh][ .]?26[45]|hevc|xvid|divx)(?![\p{L}\p{N}])/iu;
/** "Title - 05", as anime is named. */
const ABSOLUTE_NUMBER = /\s-\s\d{2,4}(?:v\d)?(?=[\s[(.]|$)/u;
const YEAR = /(?<=[^\p{L}\p{N}])(?:19|20)\d{2}(?![\p{L}\p{N}])/gu;
const TAG = /\{[^}]*\}|\[[^\]]*\]/gu;

/** Where the year of a title starts; one in brackets is surer than one that could belong to the title. */
function yearAt(name: string): number | null {
  const latest = new Date().getFullYear() + 1;
  const years = [...name.matchAll(YEAR)].filter(([year]) => Number(year) <= latest).map(({ index }) => index);
  return years.findLast((index) => name[index - 1] === "(") ?? years.at(-1) ?? null;
}

function tidy(text: string): string {
  const bare = text.replaceAll(TAG, " ").trim();
  const spaced = /\s/u.test(bare) ? bare.replaceAll("_", " ") : bare.replaceAll(/[._]/gu, " ");
  return spaced
    .replaceAll(/\s+/gu, " ")
    .replace(/[\s\-–—.,([]+$/u, "")
    .trim();
}

/** The title a file or folder name starts with, the year in it, and the text after both. */
export function titleIn(name: string): NamedTitle & { readonly rest: string } {
  const bare = withoutLeadingTags(name);
  const end = AFTER_TITLE.exec(bare)?.index ?? bare.length;
  const year = yearAt(bare.slice(0, end));
  return {
    title: tidy(bare.slice(0, year ?? end)),
    year: year === null ? null : Number(bare.slice(year, year + 4)),
    rest: bare.slice(year === null ? end : year + 4),
  };
}

/** A movie goes by its file, or by its folder when only that says the year. */
function movieOf({ relativePath }: FoundFile): NamedTitle {
  const { dir, name } = path.parse(relativePath);
  const own = titleIn(name);
  if (own.year !== null) {
    return own;
  }
  const folders = dir.split(path.sep).map((folder) => titleIn(folder));
  return folders.findLast(({ title, year }) => title !== "" && year !== null) ?? own;
}

/** A series goes by its folder, and a file beside the folders by its own name. */
function seriesOf({ relativePath }: FoundFile): NamedTitle {
  const [first = "", ...inside] = relativePath.split(path.sep);
  if (inside.length > 0) {
    const named = titleIn(first);
    return named.title === "" ? { title: first, year: null } : named;
  }
  const { name } = path.parse(first);
  const number = ABSOLUTE_NUMBER.exec(name);
  return titleIn(number === null ? name : name.slice(0, number.index));
}

/** The files by the title their names give, in the order they were found. */
export function groupTitles(files: readonly FoundFile[], type: ScannedType): readonly FoundTitle[] {
  const groups = new Map<string, NamedTitle & { readonly files: FoundFile[] }>();
  for (const file of files) {
    const { title, year } = type === "movie" ? movieOf(file) : seriesOf(file);
    const key = `${normalizeTitle(title)} ${String(year)}`;
    const group = groups.get(key) ?? { title, year, files: [] };
    group.files.push(file);
    groups.set(key, group);
  }
  return [...groups.values()];
}
