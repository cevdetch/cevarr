import { accessKeySince, API_ROOT, CALENDAR_FEED } from "../../core/auth/access-keys";
import type { AccessKey } from "../../core/auth/access-keys";
import { readCoreSettings } from "../../core/core-settings";
import type { SettingsService } from "../../core/settings";
import { asString, escapeHtml, formatDateTime } from "../html";

/** A key that was made just now, which is shown this once. */
export interface NewKey {
  readonly name: AccessKey;
  readonly key: string;
  /** The address Cevarr was opened at. */
  readonly origin: string;
}

interface Card {
  readonly title: string;
  readonly about: string;
  /** What the admin copies. */
  readonly noun: string;
  readonly shown: (made: NewKey) => string;
  readonly lost: string;
}

const CARDS: Readonly<Record<AccessKey, Card>> = {
  api: {
    title: "API key",
    about: `Lets a dashboard read the status, the queue and the calendar, at ${API_ROOT}status, ${API_ROOT}queue and ${API_ROOT}calendar. It cannot change anything. The key goes in the header X-Api-Key.`,
    noun: "API key",
    shown: ({ key }) => key,
    lost: "Programs that use the current key stop working until they get the new one.",
  },
  calendar: {
    title: "Calendar address",
    about:
      "Shows what comes out in the calendar app of your phone or computer: monitored episodes, movies and albums. Anyone who has the address can read the calendar, and nothing else.",
    noun: "calendar address",
    shown: ({ key, origin }) => `${origin}${CALENDAR_FEED}?key=${key}`,
    lost: "Calendar apps that use the current address stop updating until they get the new one.",
  },
};

// The element types list autofocus for form controls only; it is a global attribute.
const AUTOFOCUS = { autofocus: true };

function newKeyNote({ noun, shown }: Card, made: NewKey): string {
  return asString(
    <div role="group" aria-labelledby="new-key" tabindex="-1" {...AUTOFOCUS} class="mt-4">
      <p id="new-key">Copy the new {noun} now. It is not shown again.</p>
      <code class="auth__note__path mt-2">{escapeHtml(shown(made))}</code>
    </div>,
  );
}

function keyCard(name: AccessKey, since: string | null, made: NewKey | undefined): string {
  const card = CARDS[name];
  const { title, about, noun, lost } = card;
  const action = `/settings/access/${name}`;
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">{title}</h2>
        <span class="section-head__meta">{since === null ? "Off" : `On since ${escapeHtml(since)}`}</span>
      </div>
      <p class="text-muted">{about}</p>
      {made === undefined ? undefined : newKeyNote(card, made)}
      <div class="form__actions mt-4">
        {since === null ? (
          <form method="post" action={action}>
            <button type="submit" class="button button--primary">
              Make {name === "api" ? "an" : "a"} {noun}
            </button>
          </form>
        ) : (
          <>
            <form method="post" action={action} data-confirm={`Replace the ${noun}?`} data-confirm-detail={lost}>
              <button type="submit" class="button">
                Replace the {noun}
              </button>
            </form>
            <form
              method="post"
              action={`${action}/remove`}
              data-confirm={`Turn the ${noun} off?`}
              data-confirm-detail="What uses it gets nothing from then on."
            >
              <button type="submit" class="button button--ghost">
                Turn off
              </button>
            </form>
          </>
        )}
      </div>
    </article>,
  );
}

export function accessSettings(settings: SettingsService, made?: NewKey): string {
  const { timezone } = readCoreSettings(settings);
  return (["api", "calendar"] as const)
    .map((name) => {
      const since = accessKeySince(settings, name);
      const shownSince = since === null ? null : formatDateTime(since, timezone);
      return keyCard(name, shownSince, made?.name === name ? made : undefined);
    })
    .join("");
}
