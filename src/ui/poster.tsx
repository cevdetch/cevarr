import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { posterHref } from "../core/metadata/posters";
import { asString, cx, escapeHtml } from "./html";

/** The poster on the page of a title; nothing when TMDB has none. */
export function titlePoster(posterPath: string): string {
  const src = posterHref(posterPath, "w342");
  return src === null
    ? ""
    : asString(<img class="cover cover--poster" src={escapeHtml(src)} alt="" width="220" height="330" />);
}

type PictureShape = "upright" | "square";

/** Covers of albums are square. */
export function pictureShape(library: LibraryModule): PictureShape {
  return libraryFor(library).media === "audio" ? "square" : "upright";
}

/** A title in a row, as markup, with its small picture before it. An empty frame keeps the rows in line. */
export function pictured(picture: string | null, title: string, shape: PictureShape = "upright"): string {
  const frame = cx("thumb", shape === "square" && "thumb--square");
  return asString(
    <div class="pictured">
      {picture === null ? (
        <span class={frame}></span>
      ) : (
        <img
          class={frame}
          src={escapeHtml(picture)}
          alt=""
          width="40"
          height={shape === "square" ? "40" : "60"}
          loading="lazy"
        />
      )}
      <div class="pictured__text">{title}</div>
    </div>,
  );
}
