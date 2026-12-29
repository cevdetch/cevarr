import type { Notifier } from "../../core/notifications/notifier";
import { channelEvents, fieldKey, isSetUp, NOTIFICATION_CHANNELS } from "../../core/notifications/settings";
import { NOTIFICATION_EVENTS } from "../../core/notifications/types";
import type { ChannelField, NotificationAdapter } from "../../core/notifications/types";
import type { SettingsService } from "../../core/settings";
import { asString, badge, escapeHtml } from "../html";

function fieldRow(channelId: string, field: ChannelField, settings: SettingsService): string {
  const key = fieldKey(channelId, field.id);
  const id = `${channelId}-${field.id}`;
  const masked = field.secret ? settings.mask(key) : undefined;
  return asString(
    <div class="form__field">
      <label class="form__label" for={id}>
        {field.label}
      </label>
      <input
        id={id}
        name={field.id}
        type={field.secret ? "password" : "text"}
        class="form__control"
        value={field.secret ? undefined : escapeHtml(settings.get(key) ?? "")}
        placeholder={field.example}
        autocomplete="off"
        aria-describedby={`${id}-hint`}
      />
      <p class="form__hint" id={`${id}-hint`}>
        {field.hint}
        {masked === undefined ? "" : ` Saved: ${escapeHtml(masked)}. Leave blank to keep it.`}
      </p>
    </div>,
  );
}

function eventChoices(channelId: string, settings: SettingsService): string {
  const chosen = channelEvents(settings, channelId);
  return asString(
    <fieldset class="form__field">
      <legend class="form__label">Send a message when</legend>
      {NOTIFICATION_EVENTS.map(({ id, label }) =>
        asString(
          <label class="checkbox" for={`${channelId}-event-${id}`}>
            <input
              id={`${channelId}-event-${id}`}
              name={`event-${id}`}
              type="checkbox"
              checked={chosen.includes(id) ? true : undefined}
            />
            <span>{label}</span>
          </label>,
        ),
      )}
    </fieldset>,
  );
}

function channelForm({ id, fields }: NotificationAdapter, settings: SettingsService): string {
  return asString(
    <form method="post" action={`/settings/notifications/${id}`} class="form mt-4">
      {fields.map((field) => fieldRow(id, field, settings)).join("")}
      {eventChoices(id, settings)}
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Save
        </button>
      </div>
    </form>,
  );
}

function channelActions({ id, name }: NotificationAdapter): string {
  const base = `/settings/notifications/${id}`;
  return asString(
    <div class="flex gap-2 flex-wrap mt-4">
      <form method="post" action={`${base}/test`}>
        <button type="submit" class="button button--small" aria-label={`Send a test message to ${name}`}>
          Send a test
        </button>
      </form>
      <form method="post" action={`${base}/remove`} data-confirm={`Remove ${name} and what is saved for it?`}>
        <button type="submit" class="button button--small button--danger-ghost" aria-label={`Remove ${name}`}>
          Remove
        </button>
      </form>
    </div>,
  );
}

function channelCard(adapter: NotificationAdapter, settings: SettingsService, error: string | null): string {
  const { id, name, description } = adapter;
  const on = isSetUp(settings, adapter);
  const state = error === null ? badge("available", "on") : badge("failed", "failing");
  return asString(
    <article class="card" id={id}>
      <div class="section-head">
        <h2 class="card__title">{name}</h2>
        {on ? state : badge("skipped", "off")}
      </div>
      <p>{description}</p>
      {on && error !== null ? <p class="text-muted">Last message not sent. {escapeHtml(error)}</p> : undefined}
      {on ? channelActions(adapter) : undefined}
      <details class="settings-add mt-4">
        <summary class="button settings-add__toggle">{on ? "Change" : `Set up ${name}`}</summary>
        {channelForm(adapter, settings)}
      </details>
    </article>,
  );
}

/** The channels messages can go to; each is off until it has an address. */
export function notificationSettings(settings: SettingsService, notifier?: Pick<Notifier, "errorOf">): string {
  return NOTIFICATION_CHANNELS.map((adapter) =>
    channelCard(adapter, settings, notifier?.errorOf(adapter.id) ?? null),
  ).join("");
}
