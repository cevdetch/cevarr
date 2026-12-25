/** The breadcrumb links of a page, as [address, label] pairs. */
export function breadcrumbs(html: string): [string, string][] {
  const nav =
    /aria-label="Breadcrumb">(?<links>[\s\S]*?)<\/nav>/u.exec(html)?.groups?.["links"] ?? "";
  return [
    ...nav.matchAll(/<a class="back-link" href="(?<href>[^"]*)">\s*(?<label>[^<]*?)\s*<\/a>/gu),
  ].map((match) => [match.groups?.["href"] ?? "", match.groups?.["label"] ?? ""]);
}
