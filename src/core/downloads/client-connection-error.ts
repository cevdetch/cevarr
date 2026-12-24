/** The client could not be connected to or logged in to, so it was asked for nothing. */
export class ClientConnectionError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClientConnectionError";
  }
}
