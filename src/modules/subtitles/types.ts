/** `normal` is full dialogue, `sdh` adds sound descriptions, `forced` covers foreign parts only. */
export type SubtitleVariant = "normal" | "sdh" | "forced";

/** A wanted language and variant; the language is one of the supported codes. */
export interface SubtitleWish {
  readonly language: string;
  readonly variant: SubtitleVariant;
}

/** A subtitle a video already has; a null language is unknown and satisfies nothing. */
export interface ExistingSubtitle {
  readonly language: string | null;
  readonly variant: SubtitleVariant;
}

/** One file a provider offers. */
export interface SubtitleCandidate {
  readonly provider: string;
  readonly fileId: string;
  readonly language: string;
  readonly forced: boolean;
  readonly hearingImpaired: boolean;
  readonly aiTranslated: boolean;
  readonly machineTranslated: boolean;
  /** Files in the provider's result; only single-file results are usable. */
  readonly fileCount: number;
  readonly season: number | null;
  readonly episode: number | null;
  readonly releaseName: string;
  /** Every release the file is offered for, when there are several. */
  readonly releaseNames?: readonly string[];
  readonly hashMatch: boolean;
  readonly downloadCount: number;
  /** The provider's page for this subtitle. */
  readonly url: string | null;
}

/** How closely a candidate fits the video, best first. */
export type SubtitleMatchLevel = "hash" | "source" | "any";

/** Random access to a file's bytes; `read` returns fewer bytes only past the end. */
export interface RandomAccessReader {
  readonly size: number;
  readonly read: (offset: number, length: number) => Promise<Uint8Array>;
}
