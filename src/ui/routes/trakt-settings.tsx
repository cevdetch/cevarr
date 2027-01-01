import { hasTraktClientId, TRAKT_CLIENT_ID_KEY } from "../../core/lists/trakt";
import type { SettingsService } from "../../core/settings";
import { asString, badge, escapeHtml } from "../html";

/** Optional Trakt API Client ID card on Settings -> Lists; ships with no built-in key. */
export function traktSettingsCard(settings: SettingsService): string {
  const configured = hasTraktClientId(settings);
  const masked = settings.mask(TRAKT_CLIENT_ID_KEY);
  return asString(
    <article class="card" id="trakt">
      <div class="section-head">
        <h2 class="card__title">Trakt</h2>
        {configured ? badge("available", "on") : badge("skipped", "off")}
      </div>
      <p>
        Optional: enter your own Trakt API Client ID to follow public Trakt lists and watchlists. Cevarr ships with no
        built-in Trakt key and only reads public lists.
      </p>
      <form method="post" action="/settings/lists/trakt" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="trakt-client-id">
            Trakt Client ID
          </label>
          <input
            id="trakt-client-id"
            name="clientId"
            type="password"
            class="form__control"
            autocomplete="off"
            placeholder="Paste your Trakt Client ID"
            aria-describedby="trakt-client-id-hint"
          />
          <p class="form__hint" id="trakt-client-id-hint">
            {masked === null || masked === undefined
              ? "Stored secretly (masked). Leave unset to keep Trakt sources turned off."
              : `Saved: ${escapeHtml(masked)}. Leave blank to keep it.`}
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save Client ID
          </button>
        </div>
      </form>
      {configured ? (
        <form
          method="post"
          action="/settings/lists/trakt/remove"
          class="mt-4"
          data-confirm="Remove the saved Trakt Client ID? Trakt lists will stop syncing."
        >
          <button type="submit" class="button button--small button--danger-ghost">
            Remove Client ID
          </button>
        </form>
      ) : undefined}
    </article>,
  );
}
