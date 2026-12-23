import { libraryFor } from "../../core/libraries";
import { qualitiesFor, qualityName } from "../../core/releases/known-qualities";
import type { Quality, QualityProfile } from "../../core/releases/types";
import { asString, escapeHtml } from "../html";
import { formValue } from "./responses";

export interface Ladder {
  readonly qualities: readonly Quality[];
  readonly qualityDelays: readonly number[];
}

/** Every known quality of the library, each with a rank when the profile takes it. */
export function ladderFields(profile: QualityProfile): string {
  const { resolution, source } = libraryFor(profile.mediaType).qualityLabels;
  const rows = qualitiesFor(profile.mediaType, profile.qualities).map((quality, index) => {
    const name = qualityName(quality);
    const field = String(index);
    return asString(
      <tr>
        <td>
          <input name={`quality_${field}`} type="hidden" value={name} />
          <input
            name={`rank_${field}`}
            type="number"
            min="0"
            step="any"
            class="form__control"
            aria-label={`Rank of ${name}`}
            value={index < profile.qualities.length ? String(index + 1) : ""}
          />
        </td>
        <td>{escapeHtml(quality.resolution)}</td>
        <td>{escapeHtml(quality.source)}</td>
        <td>
          <input
            name={`qualityDelay_${field}`}
            type="number"
            min="0"
            step="1"
            class="form__control"
            aria-label={`Delay of ${name} in minutes`}
            value={String(profile.qualityDelays[index] ?? 0)}
          />
        </td>
      </tr>,
    );
  });
  return asString(
    <>
      <p class="form__hint">
        Rank 1 is the best. A quality without a rank is never taken. To move one between two others,
        give it a rank such as 1.5; the ranks are counted anew when you save.
      </p>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Rank</th>
              <th>{resolution}</th>
              <th>{source}</th>
              <th>Delay (min)</th>
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
    </>,
  );
}

function readDelay(form: { readonly get: (name: string) => unknown }, field: string): number {
  const minutes = Math.trunc(Number(formValue(form, `qualityDelay_${field}`) ?? "0"));
  return Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
}

/** The submitted ladder, best first. A form without ranks keeps the ladder as it is. */
export function readLadder(
  form: { readonly get: (name: string) => unknown },
  profile: QualityProfile,
): Ladder {
  const offered = qualitiesFor(profile.mediaType, profile.qualities);
  if (formValue(form, "quality_0") === null) {
    return {
      qualities: profile.qualities,
      qualityDelays: profile.qualities.map((_, index) => readDelay(form, String(index))),
    };
  }
  const byName = new Map(offered.map((quality) => [qualityName(quality), quality]));
  const rungs = offered.flatMap((_, index) => {
    const field = String(index);
    // The name travels with its rank: the ladder may have changed since the page was opened.
    const quality = byName.get(formValue(form, `quality_${field}`) ?? "");
    const asked = formValue(form, `rank_${field}`)?.trim() ?? "";
    const rank = Number(asked);
    return quality === undefined || asked === "" || !Number.isFinite(rank)
      ? []
      : [{ quality, rank, delay: readDelay(form, field) }];
  });
  const sorted = rungs.toSorted((left, right) => left.rank - right.rank);
  return {
    qualities: sorted.map((rung) => rung.quality),
    qualityDelays: sorted.map((rung) => rung.delay),
  };
}
