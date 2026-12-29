/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Logger } from "../../core/logging";
import type { Notifier } from "../../core/notifications/notifier";
import { channelValues, eventsKey, fieldKey, isSetUp, NOTIFICATION_CHANNELS } from "../../core/notifications/settings";
import { NOTIFICATION_EVENTS } from "../../core/notifications/types";
import type { NotificationAdapter } from "../../core/notifications/types";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { formValue } from "./responses";

export interface NotificationRoutesDeps {
  readonly settings: SettingsService;
  readonly logger: Logger;
  /** Sends the messages; optional so fakes stay small. */
  readonly notifier?: Pick<Notifier, "test" | "testOne" | "forgetError" | "errorOf">;
}

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/settings?section=notifications", { type, message });
}

/** Stores the form, or nothing of it when a field is wrong. */
function save(
  { settings, logger, notifier }: NotificationRoutesDeps,
  adapter: NotificationAdapter,
  form: { readonly get: (name: string) => unknown },
): Response {
  const { id, name, fields } = adapter;
  const entered: [string, string][] = [];
  for (const field of fields) {
    const typed = formValue(form, field.id)?.trim() ?? "";
    const value = typed === "" ? "" : field.parse(typed);
    if (value === null) {
      return back("error", `Not saved. ${name} cannot use what is in the field ${field.label}.`);
    }
    // A secret comes back blank when the stored one is to be kept.
    if (value !== "" || !field.secret) {
      entered.push([fieldKey(id, field.id), value]);
    }
  }
  const events = NOTIFICATION_EVENTS.map((event) => event.id).filter(
    (event) => formValue(form, `event-${event}`) !== null,
  );
  for (const [key, value] of [...entered, [eventsKey(id), events.join(",")] as const]) {
    settings.set(key, value);
  }
  notifier?.forgetError(id);
  logger.info("notification channel saved", { channel: id });
  if (isSetUp(settings, adapter)) {
    return events.length === 0
      ? back("info", `Saved. ${name} gets no messages, since nothing is ticked.`)
      : back("success", `Saved. Send a test to see whether ${name} gets it.`);
  }
  const stored = channelValues(settings, adapter);
  const missing = fields.filter((field) => field.required && stored[field.id] === "").map((field) => field.label);
  return back("info", `Saved. ${name} sends you nothing until these are filled in: ${missing.join(", ")}.`);
}

async function withChannel(
  id: string,
  act: (adapter: NotificationAdapter) => Response | Promise<Response>,
): Promise<Response> {
  const adapter = NOTIFICATION_CHANNELS.find((channel) => channel.id === id);
  const response = await (adapter === undefined ? back("error", "There is no such channel.") : act(adapter));
  return response;
}

async function sendTest(
  { settings, notifier }: NotificationRoutesDeps,
  adapter: NotificationAdapter,
): Promise<Response> {
  if (notifier === undefined || !isSetUp(settings, adapter)) {
    return back("error", `${adapter.name} is not set up.`);
  }
  const delivery = await notifier.test(adapter);
  return delivery.ok
    ? back("success", `Test message sent to ${adapter.name}.`)
    : back("error", `Not sent. ${delivery.reason}`);
}

function remove(
  { settings, logger, notifier }: NotificationRoutesDeps,
  { id, name, fields }: NotificationAdapter,
): Response {
  for (const field of fields) {
    settings.set(fieldKey(id, field.id), "");
  }
  notifier?.forgetError(id);
  logger.info("notification channel removed", { channel: id });
  return back("success", `${name} is off, and nothing of it is saved.`);
}

export function withNotificationRoutes(app: AnyElysia, deps: NotificationRoutesDeps): AnyElysia {
  return (app as Elysia)
    .post("/settings/notifications/:id", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const response = await withChannel(params.id, (adapter) => save(deps, adapter, form));
      return response;
    })
    .post("/settings/notifications/:id/test", async ({ params }): Promise<Response> => {
      const response = await withChannel(params.id, async (adapter) => {
        const sent = await sendTest(deps, adapter);
        return sent;
      });
      return response;
    })
    .post("/settings/notifications/:id/remove", async ({ params }): Promise<Response> => {
      const response = await withChannel(params.id, (adapter) => remove(deps, adapter));
      return response;
    });
}
