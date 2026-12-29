import type { NotificationAdapter, NotificationEvent } from "./types";

/** Blue, green, red and amber; Discord takes them as numbers. */
const COLORS: Readonly<Record<NotificationEvent, number>> = {
  request: 3_900_150,
  import: 2_278_750,
  failure: 15_680_580,
  health: 16_096_779,
};

const HOSTS: ReadonlySet<string> = new Set(["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"]);

function parseWebhook(value: string): string | null {
  const url = URL.parse(value);
  return url?.protocol === "https:" &&
    HOSTS.has(url.host) &&
    /^\/api\/webhooks\/\d+\/[\w-]+$/u.test(url.pathname) &&
    url.username === "" &&
    url.password === ""
    ? `https://${url.host}${url.pathname}`
    : null;
}

/** Discord reads Markdown, which a title or a name must not turn into. */
function plain(text: string): string {
  return text.replaceAll(/[\\*_~`|>[\]()#<@:-]/gu, String.raw`\$&`);
}

export const discord: NotificationAdapter = {
  id: "discord",
  name: "Discord",
  description: "Messages in a channel of your Discord server.",
  fields: [
    {
      id: "url",
      label: "Webhook URL",
      hint: "From the settings of the Discord channel, under Integrations, Webhooks.",
      example: "https://discord.com/api/webhooks/…",
      required: true,
      secret: true,
      parse: parseWebhook,
    },
  ],
  request: ({ url = "" }, { event, title, message }) => ({
    url,
    body: {
      embeds: [{ title: plain(title), description: plain(message), color: COLORS[event] }],
      allowed_mentions: { parse: [] },
    },
  }),
  refusals: new Map([
    [401, "It does not know this webhook. Copy its URL again."],
    [404, "It does not know this webhook. It may have been deleted."],
  ]),
};
