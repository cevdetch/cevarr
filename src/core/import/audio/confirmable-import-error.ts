import { ImportWaitsError } from "./album";

/** A wait the admin may end by confirming an import by hand. */
export class ConfirmableImportError extends ImportWaitsError {
  public override readonly name: string = "ConfirmableImportError";
}
