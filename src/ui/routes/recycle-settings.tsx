import { recycleDays } from "../../core/library/recycle";
import type { SettingsService } from "../../core/settings";
import { asString } from "../html";

export const MOST_RECYCLE_DAYS = 365;

/** The form that sets how long deleted and replaced files are kept. */
export function recycleSettings(settings: SettingsService): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Recycle folder</h2>
      </div>
      <p class="text-muted">
        Deleted and replaced files wait in a hidden folder of their root folder and can be put back from{" "}
        <a href="/recently-deleted#recycle-folder">Undo history</a>.
      </p>
      <form method="post" action="/settings/recycle" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="recycle-days">
            Keep files for (days)
          </label>
          <input
            id="recycle-days"
            name="days"
            class="form__control"
            type="number"
            min="0"
            max={MOST_RECYCLE_DAYS}
            step="1"
            required
            value={String(recycleDays(settings))}
            aria-describedby="recycle-days-hint"
          />
          <p class="form__hint" id="recycle-days-hint">
            They take up disk space until then. 0 turns the folder off: files are deleted at once, and those still
            waiting go within the hour.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save days
          </button>
        </div>
      </form>
    </article>,
  );
}
