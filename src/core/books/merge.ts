import { fold } from "../releases/music-tokens";

/** What a record is; a catalogue can leave out everything but "work". */
export type WorkKind = "work" | "box set" | "collection" | "study guide" | "summary" | "part";

/** A record of a work as a source lists it. */
export interface WorkRecord {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly firstPublished: number | null;
  readonly editionCount: number;
  readonly languages: readonly string[];
  readonly coverId: number | null;
}

export interface MergedWork extends WorkRecord {
  /** The records merged into this one. */
  readonly otherIds: readonly string[];
  readonly kind: WorkKind;
}

export interface MergeOptions {
  /** Every spelling of the author's name; titles often repeat it. */
  readonly authorNames: readonly string[];
  readonly birthYear: number | null;
  readonly currentYear: number;
}

export interface AuthorRecord {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly birthDate: string | null;
  readonly workCount: number;
}

export interface MergedAuthor extends AuthorRecord {
  readonly otherIds: readonly string[];
}

export interface BookTitle {
  readonly title: string;
  /** ISO 639-1. */
  readonly language: string;
}

/** A title or name as compared: no case, accents, punctuation or leading "the". */
export function titleKey(value: string): string {
  return fold(value)
    .replaceAll("ı", "i")
    .replaceAll(/['’`]/gu, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^the (?=.)/u, "");
}

// Tried in order on the folded title and subtitle.
const KINDS: readonly (readonly [WorkKind, RegExp])[] = [
  ["summary", /\b(?:summary|summaries|key takeaways|ozeti)\b/u],
  [
    "study guide",
    /\b(?:study guide|literature guide|reading guide|teachers? guide|sparknotes|cliffs ?notes|workbook|lesson plans?|companion to|accelerated reader)\b/u,
  ],
  ["part", /[[(](?:part )?\d+ ?\/ ?\d+[\])]| \d\/\d$/u],
  [
    "box set",
    /\b(?:box(?:ed)? ?set|book set|paperback set|(?:kitap|kitaplik) (?:set|takim)|seti|lu set|set of \d+|\d+ volumes|kutulu|coffret|estuche|complete collection|complete set|collection set|books? (?:set|bundle|collection)|books \d+ ?- ?\d+)\b|^box\b|\b\d+ ?- ?\d+$/u,
  ],
  [
    "collection",
    /\b(?:omnibus|anthology|collected|complete (?:works|novels|stories|poems)|selected (?:works|stories|poems)|tum eserleri|butun (?:eserleri|oykuleri|romanlari|siirleri)|secme (?:eserleri|oykuler)|toplu|kulliyati|\d roman)\b|\([^)]*\/[^)]*\/[^)]*\)/u,
  ],
];

/** Words after the title that say nothing about which work it is. */
const GENERIC_TAIL =
  /^(?:(?:a |an )?(?:novel|roman|story|stories|tales?|memoir|hikaye|buyuk hikaye)|(?:turk (?:klasikleri|kasikleri)|zamansiz eserler)(?: \d+)?|ozel baski|(?:.* )?(?:edition|edisyon|basim))$/u;

/** Words after the title that make it another work than the plain one. */
const ADAPTATION = /\b(?:graphic|screenplay|playscript|sequel|prequel|colou?ring)\b/u;

const EDITION_SUFFIX =
  /\s+(?:\d+[a-z]{2} anniversary|illustrated|special|deluxe|collectors?) edition\b.*$/iu;

const SEPARATOR = /\s*[:;]\s*|\s+[-–—/]\s+|\.\s+/u;

const JOINERS = new Set(["and", "ve"]);

interface Parsed {
  readonly record: WorkRecord;
  readonly kind: WorkKind;
  /** The title without brackets and edition notes. */
  readonly head: string;
  readonly tail: string;
  readonly subtitle: string;
}

function kindOf(record: WorkRecord): WorkKind {
  const whole = fold(`${record.title} ${record.subtitle}`).replaceAll("ı", "i").trim();
  return KINDS.find(([, pattern]) => pattern.test(whole))?.[0] ?? "work";
}

function parse(record: WorkRecord): Parsed {
  const bare = record.title
    .replaceAll(/\s*(?:\([^()]*\)|\[[^[\]]*\])/gu, "")
    .replace(EDITION_SUFFIX, "")
    .trim();
  const title = bare === "" ? record.title : bare;
  const cut = SEPARATOR.exec(title);
  return {
    record,
    kind: kindOf(record),
    head: titleKey(cut === null ? title : title.slice(0, cut.index)),
    tail: cut === null ? "" : titleKey(title.slice(cut.index + cut[0].length)),
    subtitle: titleKey(record.subtitle),
  };
}

/** Whether a title is nothing but two or more other titles in a row. */
function isSeveralTitles(key: string, titles: ReadonlySet<string>): boolean {
  const words = key.split(" ");
  /** The fewest words from `from` on split into this many titles or more. */
  function split(from: number, found: number): boolean {
    if (from === words.length) {
      return found > 1;
    }
    if (found > 0 && JOINERS.has(words[from] ?? "") && split(from + 1, found)) {
      return true;
    }
    for (let to = words.length; to > from; to--) {
      const part = words.slice(from, to).join(" ");
      if (part !== key && titles.has(part) && split(to, found + 1)) {
        return true;
      }
    }
    return false;
  }
  return split(0, 0);
}

interface Keyed {
  readonly record: WorkRecord;
  readonly kind: WorkKind;
  readonly key: string;
  readonly subtitle: string;
}

function keyed(parsed: Parsed, titles: ReadonlySet<string>, authors: ReadonlySet<string>): Keyed {
  const { record, head } = parsed;
  let { kind, tail, subtitle } = parsed;
  const whole = tail === "" ? head : `${head} ${tail}`;
  if (authors.has(tail) || GENERIC_TAIL.test(tail)) {
    tail = "";
  }
  if (authors.has(subtitle) || GENERIC_TAIL.test(subtitle)) {
    subtitle = "";
  }
  const joinsTitles = titles.has(head) && titles.has(tail) && head !== tail;
  if (kind === "work" && (joinsTitles || isSeveralTitles(whole, titles))) {
    kind = "collection";
  }
  // What follows the title is a subtitle only when the title stands alone elsewhere.
  if (tail !== "" && (kind !== "work" || !titles.has(head) || ADAPTATION.test(tail))) {
    return { record, kind, key: whole, subtitle };
  }
  if (ADAPTATION.test(subtitle)) {
    return { record, kind, key: `${head} ${subtitle}`, subtitle: "" };
  }
  return { record, kind, key: head, subtitle: subtitle || tail };
}

function earliestYear(records: readonly WorkRecord[], options: MergeOptions): number | null {
  const lowest = options.birthYear === null ? 1450 : options.birthYear + 10;
  const years = records.flatMap(({ firstPublished: year }) =>
    // 1900 stands in for an unknown year, and years far ahead are placeholders.
    year !== null && year !== 1900 && year >= lowest && year <= options.currentYear + 1
      ? [year]
      : [],
  );
  return years.length === 0 ? null : Math.min(...years);
}

/** The record with the most editions stands for the others. */
function combine(entries: readonly Keyed[], options: MergeOptions): MergedWork | null {
  const records = entries
    .map((entry) => entry.record)
    .toSorted(
      (a, b) =>
        b.editionCount - a.editionCount ||
        Number(a.coverId === null) - Number(b.coverId === null) ||
        a.id.localeCompare(b.id, "en", { numeric: true }),
    );
  const [main] = records;
  const kind = entries[0]?.kind;
  if (main === undefined || kind === undefined) {
    return null;
  }
  return {
    id: main.id,
    title: main.title,
    subtitle: main.subtitle || (records.find((record) => record.subtitle !== "")?.subtitle ?? ""),
    firstPublished: earliestYear(records, options),
    editionCount: records.reduce((sum, record) => sum + record.editionCount, 0),
    languages: [...new Set(records.flatMap((record) => record.languages))],
    coverId: main.coverId ?? records.find((record) => record.coverId !== null)?.coverId ?? null,
    otherIds: records.slice(1).map((record) => record.id),
    kind,
  };
}

/** One author's records, with those of the same work made one. Most editions first. */
export function mergeWorks(
  records: readonly WorkRecord[],
  options: MergeOptions,
): readonly MergedWork[] {
  const authors = new Set(options.authorNames.map((name) => titleKey(name)));
  const parsed = records
    .filter((record) => record.title !== "__None__" && titleKey(record.title) !== "")
    .map((record) => parse(record));
  const titles = new Set(
    parsed.filter((entry) => entry.kind === "work" && entry.tail === "").map((entry) => entry.head),
  );
  const groups = Map.groupBy(
    parsed.map((entry) => keyed(entry, titles, authors)),
    (entry) => `${entry.kind}\n${entry.key}`,
  );
  const merged: (MergedWork | null)[] = [];
  for (const group of groups.values()) {
    // Two different subtitles under one title are two works, as in a series.
    const subtitles = new Set(group.map((entry) => entry.subtitle).filter((value) => value !== ""));
    const apart = Map.groupBy(group, (entry) => (subtitles.size > 1 ? entry.subtitle : ""));
    for (const entries of apart.values()) {
      merged.push(combine(entries, options));
    }
  }
  return merged.filter((work) => work !== null).toSorted((a, b) => b.editionCount - a.editionCount);
}

function yearIn(date: string | null): string | null {
  return /\d{4}/u.exec(date ?? "")?.[0] ?? null;
}

/**
 * The records of one person made one: the same name, or a name the other is also
 * known by, and no other birth year. The record with the most works comes first.
 */
export function mergeAuthors(records: readonly AuthorRecord[]): readonly MergedAuthor[] {
  const merged: MergedAuthor[] = [];
  for (const record of records.toSorted((a, b) => b.workCount - a.workCount)) {
    const name = titleKey(record.name);
    const born = yearIn(record.birthDate);
    const index = merged.findIndex((author) => {
      const other = yearIn(author.birthDate);
      return (
        (born === null || other === null || born === other) &&
        (titleKey(author.name) === name ||
          author.aliases.some((alias) => titleKey(alias) === name) ||
          record.aliases.some((alias) => titleKey(alias) === titleKey(author.name)))
      );
    });
    const author = merged[index];
    if (author === undefined) {
      merged.push({ ...record, otherIds: [] });
      continue;
    }
    merged[index] = {
      ...author,
      aliases: [...new Set([...author.aliases, record.name, ...record.aliases])].filter(
        (alias) => alias !== author.name,
      ),
      birthDate: author.birthDate ?? record.birthDate,
      workCount: author.workCount + record.workCount,
      otherIds: [...author.otherIds, record.id],
    };
  }
  return merged;
}

/**
 * The titles editions carry, by language, the most common first. An edition in
 * several languages does not tell which one its title is in.
 */
export function editionTitles(
  editions: readonly { readonly title: string; readonly languages: readonly string[] }[],
): readonly BookTitle[] {
  const counts = new Map<
    string,
    { readonly language: string; count: number; readonly spellings: Map<string, number> }
  >();
  for (const { title: written, languages } of editions) {
    const [language, second] = languages;
    const title = written.replace(/[\s:;/]+$/u, "");
    if (language === undefined || second !== undefined || titleKey(title) === "") {
      continue;
    }
    const key = `${language}\n${titleKey(title)}`;
    const known = counts.get(key);
    if (known === undefined) {
      counts.set(key, { language, count: 1, spellings: new Map([[title, 1]]) });
    } else {
      known.count += 1;
      known.spellings.set(title, (known.spellings.get(title) ?? 0) + 1);
    }
  }
  return [...counts.values()]
    .toSorted((a, b) => b.count - a.count)
    .map(({ spellings, language }) => {
      // Spellings that differ in "The" or in case count as one title, named as most write it.
      const [title = ""] = [...spellings].toSorted((a, b) => b[1] - a[1])[0] ?? [];
      return { title, language };
    });
}
