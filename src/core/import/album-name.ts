import { libraryFor } from "../libraries";
import type { ItemRow } from "../library/repository";
import { clipName, renderName } from "./naming";

export interface AlbumTrackNameInput {
  readonly item: ItemRow;
  readonly artist: string;
  readonly title: string;
  readonly disc: number;
  readonly discTotal: number;
  readonly track: number;
  readonly quality: string | null;
  readonly extension: string;
}

/** The place of an album track below its root folder, matching what an import writes. */
export function albumTrackName({
  item,
  artist,
  title,
  disc,
  discTotal,
  track,
  quality,
  extension,
}: AlbumTrackNameInput): string {
  const { namingTemplate } = libraryFor("music");
  const template = item.year === null ? namingTemplate.replace(" ({{year}})/", "/") : namingTemplate;
  return renderName({
    item,
    module: "music",
    quality,
    extension: extension.toLowerCase(),
    template,
    extra: {
      artist: clipName(artist),
      album: clipName(item.title),
      title: clipName(title),
      disc: discTotal > 1 ? `${String(disc)}-` : null,
      track,
    },
  });
}
