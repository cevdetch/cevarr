/** The download client turned the release down: nothing was added. */
export class ReleaseRejectedError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReleaseRejectedError";
  }
}
