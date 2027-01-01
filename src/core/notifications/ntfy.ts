import { parseBaseUrl } from "../base-url";
import type { NotificationAdapter, NotificationEvent } from "./types";

/** ntfy shows these as emoji. */
const TAGS: Readonly<Record<NotificationEvent, string>> = {
  request: "raising_hand",
  report: "wrench",
  import: "white_check_mark",
  failure: "x",
  health: "warning",
};

const REFUSED = "It did not accept the access token, or the topic needs one.";

export const ntfy: NotificationAdapter = {
  id: "ntfy",
  name: "ntfy",
  description: "Messages on a phone, through the ntfy app and a server of your own or ntfy.sh.",
  fields: [
    {
      id: "server",
      label: "Server",
      hint: "The address of the ntfy server as phones reach it, without the topic. Once it is saved, members can enter a topic of their own.",
      example: "https://ntfy.sh",
      required: true,
      secret: false,
      parse: parseBaseUrl,
    },
    {
      id: "topic",
      label: "Topic",
      hint: "Subscribe to the same topic in the app. On ntfy.sh everyone who knows it can read along, so choose one that is hard to guess.",
      required: true,
      secret: false,
      parse: (value) => (/^[\w-]{1,64}$/u.test(value) ? value : null),
    },
    {
      id: "token",
      label: "Access token",
      hint: "Only for a server that asks for one.",
      required: false,
      secret: true,
      parse: (value) => (/^[\w-]+$/u.test(value) ? value : null),
    },
  ],
  // As JSON to the server itself, since a header cannot carry a title in every script.
  request: ({ server = "", topic, token = "" }, { event, title, message }) => ({
    url: `${server}/`,
    headers: token === "" ? undefined : { Authorization: `Bearer ${token}` },
    body: { topic, title, message, tags: [TAGS[event]] },
  }),
  refusals: new Map([
    [401, REFUSED],
    [403, REFUSED],
  ]),
};
