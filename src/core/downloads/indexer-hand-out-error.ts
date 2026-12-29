/** The indexer did not hand out the file of a release, which says nothing about the release or the client. */
export class IndexerHandOutError extends Error {
  public constructor(reason: string, options?: ErrorOptions) {
    super(`the indexer did not hand out the NZB file (${reason})`, options);
    this.name = "IndexerHandOutError";
    this.reason = reason;
  }

  /** What the indexer answered, in a few words. */
  public readonly reason: string;
}
