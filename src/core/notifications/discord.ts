import type { NotificationAdapter, NotificationEvent } from "./types";

/** Blue, orange, green, red and amber; Discord takes them as numbers. */
const COLORS: Readonly<Record<NotificationEvent, number>> = {
  request: 3_900_150,
  report: 15_105_570,
  import: 2_278_750,
  failure: 15_680_580,
  health: 16_096_779,
};

/** Discord embed limits from the Discord API specification. */
const MAX_EMBED_TITLE = 256;
const MAX_EMBED_DESCRIPTION = 4096;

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

/** Discord reads Markdown, which a title, name, or member note must not turn into. */
function plain(text: string): string {
  return text.replaceAll(/[\\*_~`|>[\]()#<@:-]/gu, String.raw`\$&`);
}

/** Clips escaped text to Discord's embed limit without splitting a surrogate pair or backslash escape. */
function clipEscaped(escaped: string, limit: number): string {
  const wellFormed = escaped.toWellFormed();
  if (wellFormed.length <= limit) {
    return wellFormed;
  }
  let end = limit - 1;
  if (end > 0 && (wellFormed.codePointAt(end - 1) ?? 0) > 65_535) {
    end -= 1;
  }
  let slashes = 0;
  while (end - 1 - slashes >= 0 && wellFormed[end - 1 - slashes] === "\\") {
    slashes += 1;
  }
  if (slashes % 2 === 1) {
    end -= 1;
  }
  return `${wellFormed.slice(0, end)}…`;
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
      embeds: [
        {
          title: clipEscaped(plain(title), MAX_EMBED_TITLE),
          description: clipEscaped(plain(message), MAX_EMBED_DESCRIPTION),
          color: COLORS[event],
        },
      ],
      allowed_mentions: { parse: [] },
    },
  }),
  refusals: new Map([
    [401, "It does not know this webhook. Copy its URL again."],
    [404, "It does not know this webhook. It may have been deleted."],
  ]),
};
