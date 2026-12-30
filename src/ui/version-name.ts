import { nameOnDisk } from "../core/library/version-names";
import type { ItemVersion } from "../core/library/versions";
import { OWN_VERSION_NAME } from "./versions-card";

export const NAME_LIMIT = 40;

/** A typed name with single spaces and none around it. */
export function tidyName(typed: string | null): string {
  return (typed ?? "").replaceAll(/\s+/gu, " ").trim();
}

/** Why a version cannot have this name beside the others of its title, or null when it can. */
export function nameRefusal(name: string, others: readonly Pick<ItemVersion, "name">[]): string | null {
  if (name === "") {
    return "Enter a name, such as 4K.";
  }
  if (name.length > NAME_LIMIT) {
    return `Use at most ${String(NAME_LIMIT)} characters.`;
  }
  if (!/[\p{L}\p{N}]/u.test(name)) {
    return "Use at least one letter or digit.";
  }
  if (nameOnDisk(name) === nameOnDisk(OWN_VERSION_NAME)) {
    return `${OWN_VERSION_NAME} is the version every title has. Choose another name.`;
  }
  const taken = others.find((other) => nameOnDisk(other.name) === nameOnDisk(name));
  return taken === undefined ? null : `There is already a version "${taken.name}".`;
}
