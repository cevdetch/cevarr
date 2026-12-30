import { posterHref } from "../core/metadata/posters";
import { asString, escapeHtml } from "./html";

/** The poster on the page of a title; nothing when TMDB has none. */
export function titlePoster(posterPath: string): string {
  const src = posterHref(posterPath, "w342");
  return src === null
    ? ""
    : asString(<img class="cover cover--poster" src={escapeHtml(src)} alt="" width="220" height="330" />);
}
