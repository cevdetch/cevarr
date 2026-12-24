/** An address of the wanted page: its path, query and anchor, nothing else. */
const WANTED_ADDRESS = /^\/wanted(?:\?[\w.~*%&=+-]*)?(?:#[\w-]+)?$/u;

/** The wanted list to go back to, or null for any other address. */
export function wantedReturn(address: string | null): string | null {
  return address !== null && WANTED_ADDRESS.test(address) ? address : null;
}
