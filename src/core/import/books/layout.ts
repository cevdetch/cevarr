import path from "node:path";
import type { BookFacts } from "../../releases/books";
import { clipName, sanitizeComponent } from "../naming";

/** `<author>/<series>/<position> - <title>/<title>.<ext>`; the naming template is for videos. */

function component(name: string): string {
  // A leading dot would hide the folder or file from the media server.
  return sanitizeComponent(clipName(name.replace(/^[\s.]+/u, "")));
}

/** "2.5" as "02.5". */
function padded(position: string): string {
  return position.replace(/^\d+/u, (digits) => digits.padStart(2, "0"));
}

/** The names the files of a book get, from the root folder, in the given order. */
export function bookPaths(
  title: string,
  { authors, series }: BookFacts,
  extensions: readonly string[],
): readonly string[] {
  const position = series?.position ?? null;
  const book = position === null ? title : `${padded(String(position))} - ${title}`;
  const folder = path.join(
    component(authors[0]?.name ?? ""),
    ...(series === null ? [] : [component(series.name)]),
    component(book),
  );
  const name = component(title);
  const digits = Math.max(2, String(extensions.length).length);
  return extensions.map((extension, index) => {
    const number = extensions.length === 1 ? "" : ` - ${String(index + 1).padStart(digits, "0")}`;
    return path.join(folder, `${name}${number}.${extension}`);
  });
}

/** The same files in "<author>/<title> (<year>)", for a book that cannot have its usual folder. */
export function apartPaths(
  paths: readonly string[],
  { title, year }: { readonly title: string; readonly year: number },
): readonly string[] {
  const folder = component(`${title} (${String(year)})`);
  return paths.map((file) => path.join(file.split(path.sep)[0] ?? "", folder, path.basename(file)));
}
