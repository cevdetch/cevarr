/** The client could not be connected to or logged in to, so it was asked for nothing. */
export class ClientConnectionError extends Error {
  /** The client answered and would not let Cevarr in. */
  public readonly refused: boolean;

  public constructor(message: string, options?: ErrorOptions & { readonly refused?: boolean }) {
    super(message, options);
    this.name = "ClientConnectionError";
    this.refused = options?.refused === true;
  }
}
