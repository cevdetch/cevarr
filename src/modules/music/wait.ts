/** MusicBrainz takes one request a second, longer than the server keeps a silent request open. */
export function waitFor(
  server: { readonly timeout: (request: Request, seconds: number) => void } | null,
  request: Request,
): void {
  server?.timeout(request, 0);
}
