import type { Quality } from "../types";

function ladder(source: string, formats: readonly string[]): readonly Quality[] {
  return formats.map((resolution) => ({ resolution, source }));
}

/** Best first. */
export const EBOOK_QUALITIES = ladder("Ebook", ["EPUB", "AZW3", "MOBI", "PDF"]);

/** Best first; "Unstated" is an audiobook whose name gives no format of the two. */
export const AUDIOBOOK_QUALITIES = ladder("Audiobook", ["M4B", "MP3", "Unstated"]);

export function parseBookQuality(input: string): Quality | null {
  const wanted = input.trim().toLowerCase();
  const found = [...EBOOK_QUALITIES, ...AUDIOBOOK_QUALITIES].find(
    (quality) => `${quality.resolution} ${quality.source}`.toLowerCase() === wanted,
  );
  return found ?? null;
}
