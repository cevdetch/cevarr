import path from "node:path";
import type { DownloadFile } from "./collect";

/** Finds files that look like copies of one another, which must not be heard as parts. */

/** "X (1)", "X - Copy" and "X copy (2)" are all copies of "X". */
const COPY_MARK =
  /(?<![\s-])(?:\s*\(\d{1,2}\)|\s*\(copy\)|(?:\s*-)?\s*\bcopy(?:\s*\(\d{1,2}\))?)$/iu;

export interface Placed {
  readonly file: DownloadFile;
  readonly folder: string;
  /** Disc and track. */
  readonly place: string;
}

function stemOf({ file }: Placed): string {
  return path.basename(file.name, path.extname(file.name));
}

function baseOf(part: Placed): string {
  return `${part.folder}/${stemOf(part).replace(COPY_MARK, "").toLowerCase()}`;
}

/** Groups whose disc and track do not tell every file apart. */
function alike(
  parts: readonly Placed[],
  by: (part: Placed) => string,
): readonly (readonly Placed[])[] {
  return [...Map.groupBy(parts, by).values()].filter(
    (group) => new Set(group.map(({ place }) => place)).size < group.length,
  );
}

/** A name and the name with a copy mark. */
function isMarked(group: readonly Placed[]): boolean {
  const marked = group.filter((part) => COPY_MARK.test(stemOf(part))).length;
  return marked > 0 && marked < group.length;
}

function told(group: readonly Placed[], words: string): string {
  const names = group.slice(0, 2).map(({ file }) => `"${file.relativePath}"`);
  return `${names.join(" and ")} ${words}`;
}

export interface Copies {
  /** Same content size and same name but for a copy mark. */
  readonly certain: readonly string[];
  /** One of the two only, which a person can settle. */
  readonly possible: readonly string[];
}

export function copiesAmong(parts: readonly Placed[]): Copies {
  const sameSize = alike(parts, ({ file }) => String(file.size));
  const certain = sameSize.flatMap((group) =>
    alike(group, baseOf).filter((same) => isMarked(same)),
  );
  if (certain.length > 0) {
    return {
      certain: certain.map((group) => told(group, "look like copies of one file, not like parts.")),
      possible: [],
    };
  }
  const possible = [...sameSize, ...alike(parts, baseOf).filter((group) => isMarked(group))];
  const [first] = possible;
  return {
    certain: [],
    possible: first === undefined ? [] : [told(first, "may be copies of one file.")],
  };
}
