import type { AbsentFolder } from "../core/library/gone-files";

/** Says that a library folder looks like a disk that is not there; plain text. */
export function absentFolderWords({ path, files }: AbsentFolder): string {
  const still = files === 1 ? "Its file is" : `Its ${String(files)} files are`;
  return `The files in ${path} cannot be found. Check that its disk is connected. ${still} still listed.`;
}
