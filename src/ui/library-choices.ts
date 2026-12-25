import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import type { ModuleContext } from "../core/modules";

export interface Choice {
  readonly id: number;
  readonly name: string;
}

export interface Choices {
  readonly profiles: readonly Choice[];
  readonly folders: readonly Choice[];
}

/** The quality profiles and root folders an item of a library can have. */
export function libraryChoices(
  context: Pick<ModuleContext, "library" | "releases">,
  module: LibraryModule,
): Choices {
  return {
    profiles: context.releases
      .listQualityProfilesByMediaType(module)
      .map(({ id, name }) => ({ id, name })),
    folders: context.library
      .findRootFolders(module)
      .map((folder) => ({ id: folder.id, name: folder.path })),
  };
}

/** The id behind a submitted choice, or null for none and for one that was not on offer. */
export function chosenId(value: string | null, choices: readonly Choice[]): number | null {
  return choices.find((choice) => String(choice.id) === value)?.id ?? null;
}

/** The profile a new item starts with. */
export function defaultProfileId(module: LibraryModule, { profiles }: Choices): number | null {
  const { name } = libraryFor(module).defaultQualityProfile;
  const profile = profiles.find((entry) => entry.name === name) ?? profiles[0];
  return profile?.id ?? null;
}
