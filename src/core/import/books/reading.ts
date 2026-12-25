/** What a book file says of itself. */
export interface BookMetadata {
  readonly title: string | null;
  readonly authors: readonly string[];
  /** As written in the file. */
  readonly language: string | null;
}

/** An unreadable or protected file has the reason, as a sentence. */
export type BookReading =
  | {
      readonly ok: true;
      readonly quality: "AZW3" | "EPUB" | "MOBI" | "PDF";
      /** Null when the file's own description was not read. */
      readonly metadata: BookMetadata | null;
    }
  | { readonly ok: false; readonly reason: string };

export const NO_METADATA: BookMetadata = { title: null, authors: [], language: null };

export function protectedBy(name: string, how: string): BookReading {
  return {
    ok: false,
    reason: `"${name}" is protected with DRM (${how}). Protection is not removed.`,
  };
}

export function damaged(name: string, kind: string): BookReading {
  return { ok: false, reason: `"${name}" is damaged or is not ${kind}.` };
}
