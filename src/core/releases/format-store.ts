import type { Database } from "bun:sqlite";
import type { ReadFormat } from "./format-import";
import { createReleasesRepository } from "./repository";

/** The guides give what nobody should download this score or a lower one. */
const REFUSED_FROM = -10_000;

export interface FormatImport {
  readonly formats: readonly ReadFormat[];
  /** Profiles that get the suggested scores. */
  readonly profileIds: readonly number[];
  /** Whether a format takes the place of one with its name. */
  readonly replace: boolean;
}

export interface FormatImportResult {
  readonly added: number;
  readonly replaced: number;
  /** Names that were there already and stay as they are. */
  readonly kept: readonly string[];
}

/** Stores what was read, all of it or nothing. */
export function storeFormats(db: Database, { formats, profileIds, replace }: FormatImport): FormatImportResult {
  const repository = createReleasesRepository(db);
  const ids = new Map(repository.listCustomFormats().map(({ id, name }) => [name, id]));
  const kept: string[] = [];
  const scores = new Map<number, number>();
  let added = 0;
  let replaced = 0;
  db.transaction(() => {
    for (const { name, conditions, score } of formats) {
      let id = ids.get(name);
      if (id === undefined) {
        ({ id } = repository.createCustomFormat({ name, conditions }));
        ids.set(name, id);
        added += 1;
      } else if (replace) {
        repository.updateCustomFormat(id, { conditions });
        replaced += 1;
      } else {
        kept.push(name);
        continue;
      }
      if (score !== null && score !== 0) {
        scores.set(id, score);
      }
    }
    for (const profileId of profileIds) {
      const before = repository.findQualityProfile(profileId)?.formatScores ?? [];
      repository.setProfileFormatScores(profileId, [
        ...before.filter(({ formatId }) => !scores.has(formatId)),
        ...[...scores].map(([formatId, score]) =>
          score <= REFUSED_FROM ? { formatId, score: 0, refuses: true } : { formatId, score },
        ),
      ]);
    }
  })();
  return { added, replaced, kept };
}
