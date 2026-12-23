/** Pages shaped like the site's, trimmed, with made-up names. */

export interface PageItem {
  readonly id: number;
  readonly releases: readonly string[];
  readonly rating?: string;
  /** Where the item links to, when not to a subtitle of its own page. */
  readonly href?: string;
}

function itemOf(path: string, item: PageItem): string {
  const releases = item.releases.map((release) => `<li>${release}</li>`).join("\n");
  return `<li class='item '>
  <div class='col-info'>
    <div class='topright'> <span class='language farsi-persian'>Turkish</span>
      <span class='rate ${item.rating ?? "not rated"}'></span> </div>
    <div class=''><ul class='scrolllist'>
      ${releases}
    </ul></div>
  </div>
  <div class='comment-col'><div class='vertical-middle'> <b>By <a href="/u/1">
someone
</a></b><p>A comment</p></div></div>
  <a class='download icon-download' href='${item.href ?? `/subtitles/${path}/${item.id}`}'></a>
</li>`;
}

export function subtitlePage(
  path: string,
  imdbId: string | null,
  items: readonly PageItem[] = [],
): Response {
  const title =
    imdbId === null
      ? ""
      : `<h2>A title <a target="_blank" class="imdb" href="https://www.imdb.com/title/${imdbId}">Imdb</a></h2>`;
  const html = `<!DOCTYPE html>
<html lang="en"><body>
<div class="subtitles byFilm"><div class="box clearfix"><div class="top left">
  <div class="header">${title}</div>
</div></div></div>
<ul class="rating-guide delimited"><li> <span class="positive">Subtitles rated good</span> </li></ul>
<ul class='sublist larglist'>
<div class='ads beforetext'></div>
${items.map((item) => itemOf(path, item)).join("\n")}
</ul>
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}
