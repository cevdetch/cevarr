/** The client took the torrent, but which one it became is not known. */
export class TorrentUnmatchedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TorrentUnmatchedError";
  }
}
