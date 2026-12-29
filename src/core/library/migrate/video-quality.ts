import { qualityName } from "../../releases/known-qualities";
import { parseRelease, qualityOf } from "../../releases/parser";
import type { Quality } from "../../releases/types";

/** The quality Radarr and Sonarr call by this name, such as "WEBDL-1080p"; null for "Unknown". */
export function oldVideoQuality(name: string): Quality | null {
  // The year marks where a release name stops being a title.
  return qualityOf(parseRelease(`Title.2000.${name}.`));
}

export function oldVideoQualityName(name: string): string | null {
  const quality = oldVideoQuality(name);
  return quality === null ? null : qualityName(quality);
}
