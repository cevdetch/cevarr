/** The release has nothing to hand to the client. */
export class NoDownloadLinkError extends Error {
  public constructor() {
    super("The selected release has no download link.");
    this.name = "NoDownloadLinkError";
  }
}
