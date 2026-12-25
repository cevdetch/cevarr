/** The address of a server as it is stored; null when it is not a usable one. */
export function parseBaseUrl(value: string): string | null {
  const url = URL.parse(value.trim());
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  return url.href.replace(/\/+$/u, "");
}
