/** The indexer answered with an error of its own, such as a wrong key. The message is its reason. */
export class IndexerRefusedError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IndexerRefusedError";
  }
}
