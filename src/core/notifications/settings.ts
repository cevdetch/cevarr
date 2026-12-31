import type { SettingDefinition, SettingsService } from "../settings";
import { WEB_PUSH_SETTINGS } from "../web-push/keys";
import { discord } from "./discord";
import { ntfy } from "./ntfy";
import { NOTIFICATION_EVENTS } from "./types";
import type { ChannelValues, NotificationAdapter, NotificationEvent } from "./types";
import { webhook } from "./webhook";

/** In the order the settings show them. */
export const NOTIFICATION_CHANNELS: readonly NotificationAdapter[] = [ntfy, discord, webhook];

/** The problems a message was sent for already, as JSON. */
export const KNOWN_PROBLEMS = "notifications.knownProblems";

export function fieldKey(channelId: string, fieldId: string): string {
  return `notifications.${channelId}.${fieldId}`;
}

export function eventsKey(channelId: string): string {
  return fieldKey(channelId, "events");
}

function channelSettings({ id, fields }: NotificationAdapter): readonly SettingDefinition[] {
  const everything = NOTIFICATION_EVENTS.map((event) => event.id).join(",");
  return [
    { key: eventsKey(id), default: everything },
    ...fields.map((field) => ({ key: fieldKey(id, field.id), default: "", secret: field.secret })),
  ];
}

export const NOTIFICATION_SETTINGS: readonly SettingDefinition[] = [
  { key: KNOWN_PROBLEMS, default: "[]" },
  ...NOTIFICATION_CHANNELS.flatMap((adapter) => channelSettings(adapter)),
  ...WEB_PUSH_SETTINGS,
];

export function channelValues(settings: SettingsService, { id, fields }: NotificationAdapter): ChannelValues {
  return Object.fromEntries(
    fields.map((field) => {
      const key = fieldKey(id, field.id);
      return [field.id, (field.secret ? settings.getSecret(key) : settings.get(key)) ?? ""];
    }),
  );
}

/** Whether everything the channel needs is filled in; without that it is off. */
export function isSetUp(settings: SettingsService, adapter: NotificationAdapter): boolean {
  const values = channelValues(settings, adapter);
  return adapter.fields.every(({ id, required }) => !required || values[id] !== "");
}

export function channelEvents(settings: SettingsService, channelId: string): readonly NotificationEvent[] {
  const chosen = (settings.get(eventsKey(channelId)) ?? "").split(",");
  return NOTIFICATION_EVENTS.map(({ id }) => id).filter((id) => chosen.includes(id));
}
