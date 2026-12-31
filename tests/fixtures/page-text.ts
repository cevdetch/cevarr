/** The text of a piece of HTML, as a parser reads it; `between` goes after each run of text. */
export function pageText(html: string, between = ""): string {
  let text = "";
  new HTMLRewriter()
    .onDocument({
      text: (chunk) => {
        text += chunk.lastInTextNode ? chunk.text + between : chunk.text;
      },
    })
    .transform(html);
  return text;
}

/** The same with a space after each run of text, on one line. */
export function lineOfText(html: string): string {
  return pageText(html, " ").replaceAll(/\s+/gu, " ").trim();
}
