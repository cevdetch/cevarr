/** The release is already in flight or imported. */
export class AlreadyGrabbedError extends Error {
  public constructor() {
    super("Release already grabbed.");
    this.name = "AlreadyGrabbedError";
  }
}
