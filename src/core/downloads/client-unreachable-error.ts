/** The client stopped answering after it was signed in to. */
export class ClientUnreachableError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClientUnreachableError";
  }
}
