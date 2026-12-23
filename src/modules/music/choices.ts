import { libraryFor } from "../../core/libraries";
import type { MusicDeps } from "../../core/modules";
import type { Choice, Choices } from "./views";

export function musicChoices(context: Pick<MusicDeps, "library" | "releases">): Choices {
  return {
    profiles: context.releases
      .listQualityProfilesByMediaType("music")
      .map(({ id, name }) => ({ id, name })),
    folders: context.library
      .findRootFolders("music")
      .map((folder) => ({ id: folder.id, name: folder.path })),
  };
}

export function defaultProfileId(choices: Choices): number | null {
  const { name } = libraryFor("music").defaultQualityProfile;
  const profile = choices.profiles.find((entry) => entry.name === name) ?? choices.profiles[0];
  return profile?.id ?? null;
}

/** The id behind a submitted choice, or null for none and for one that was not on offer. */
export function chosenId(value: string | null, choices: readonly Choice[]): number | null {
  return choices.find((choice) => String(choice.id) === value)?.id ?? null;
}
