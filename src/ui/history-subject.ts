import type { EpisodePlace } from "../core/library/repository";
import { episodeCode, episodeHref, moduleHref } from "./html";

/**
 * What a history event is about: the item's name, with the episode when the
 * event has one, and the page it links to.
 */
export function historySubject(
  item: { readonly id: number; readonly module: string; readonly title: string } | null,
  episodeId: number | null,
  places: ReadonlyMap<number, EpisodePlace>,
): { readonly name: string | null; readonly href: string | null } {
  if (item === null) {
    return { name: null, href: null };
  }
  const place = episodeId === null ? undefined : places.get(episodeId);
  if (episodeId === null || place === undefined || place.itemId !== item.id) {
    return { name: item.title, href: moduleHref(item.module, item.id) };
  }
  return {
    name: `${item.title} ${episodeCode(place.seasonNumber, place.episodeNumber)}`,
    href: episodeHref(item.id, place.seasonId, episodeId),
  };
}
