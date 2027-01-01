import type { NotificationAdapter } from "./types";

function parseAddress(value: string): string | null {
  const url = URL.parse(value);
  return url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === ""
    ? url.href
    : null;
}

export const webhook: NotificationAdapter = {
  id: "webhook",
  name: "Webhook",
  description: "Each message as JSON to an address of your choice, such as Home Assistant or n8n.",
  fields: [
    {
      id: "url",
      label: "Address",
      hint: "Gets a POST with the fields event (request, report, import, failure or health), title and message.",
      example: "http://homeassistant:8123/api/webhook/…",
      required: true,
      // Such an address often carries its own key.
      secret: true,
      parse: parseAddress,
    },
  ],
  request: ({ url = "" }, { event, title, message }) => ({ url, body: { event, title, message } }),
  refusals: new Map(),
};
