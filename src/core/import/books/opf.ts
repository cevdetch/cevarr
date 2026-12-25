import type { BookRow } from "../../books/repository";

/** The `metadata.opf` beside a book, with series fields as calibre writes them. */

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escaped(value: string): string {
  return (
    value
      // Characters XML 1.0 has no way to hold.
      .replaceAll(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")
      .replaceAll(/[&<>"']/gu, (character) => ENTITIES[character] ?? character)
  );
}

function element(name: string, value: string, attributes = ""): readonly string[] {
  return value === "" ? [] : [`    <${name}${attributes}>${escaped(value)}</${name}>`];
}

function meta(name: string, content: string): string {
  return `    <meta name="${name}" content="${escaped(content)}"/>`;
}

export function bookOpf(book: BookRow, title: string, authors: readonly string[]): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="book-id">',
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">',
    ...element("dc:title", title),
    ...authors.flatMap((author) => element("dc:creator", author, ' opf:role="aut"')),
    ...element("dc:language", book.language),
    ...element(
      "dc:identifier",
      book.providerId,
      ` id="book-id" opf:scheme="${escaped(book.provider.toUpperCase())}"`,
    ),
    ...element("dc:description", book.overview),
    ...element("dc:date", book.firstPublished === null ? "" : String(book.firstPublished)),
    ...(book.seriesName === null ? [] : [meta("calibre:series", book.seriesName)]),
    ...(book.seriesName === null || book.seriesPosition === null
      ? []
      : [meta("calibre:series_index", book.seriesPosition)]),
    "  </metadata>",
    "</package>",
    "",
  ].join("\n");
}
