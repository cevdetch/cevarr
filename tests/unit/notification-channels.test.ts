import { describe, expect, test } from "bun:test";
import { discord } from "../../src/core/notifications/discord";
import { ntfy } from "../../src/core/notifications/ntfy";
import type { NotificationAdapter } from "../../src/core/notifications/types";
import { webhook } from "../../src/core/notifications/webhook";
import { MAX_REPORT_NOTE_LENGTH, sanitizeReportText } from "../../src/core/requests/reports";

const MESSAGE = { event: "failure", title: "Download failed: Film", message: "No seeders" } as const;

function parse(adapter: NotificationAdapter, fieldId: string, value: string): string | null | undefined {
  return adapter.fields.find(({ id }) => id === fieldId)?.parse(value);
}

describe("ntfy", () => {
  const values = { server: "https://ntfy.example", topic: "cevarr" };

  test("gets the topic, the words and a tag as JSON at its root", () => {
    expect(ntfy.request(values, MESSAGE)).toEqual({
      url: "https://ntfy.example/",
      headers: undefined,
      body: { topic: "cevarr", title: "Download failed: Film", message: "No seeders", tags: ["x"] },
    });
    expect(ntfy.request(values, { event: "report", title: "sam reported a problem", message: "Wrong audio" })).toEqual({
      url: "https://ntfy.example/",
      headers: undefined,
      body: { topic: "cevarr", title: "sam reported a problem", message: "Wrong audio", tags: ["wrench"] },
    });
  });

  test("gets the access token only when there is one", () => {
    const { headers } = ntfy.request({ ...values, ...Object.fromEntries([["token", "tk_1"]]) }, MESSAGE);
    expect(headers).toEqual({ Authorization: "Bearer tk_1" });
  });

  test.each(["with space", "a/b", "ä", "x".repeat(65)])("refuses the topic %p", (topic) => {
    expect(parse(ntfy, "topic", topic)).toBeNull();
  });

  test("refuses a server that is no web address", () => {
    expect(parse(ntfy, "server", "ftp://ntfy.example")).toBeNull();
    expect(parse(ntfy, "server", "https://ntfy.example/")).toBe("https://ntfy.example");
  });
});

describe("Discord", () => {
  const address = "https://discord.com/api/webhooks/1/abc";

  test("gets the words without its Markdown, and may ping no one", () => {
    const { url, body } = discord.request(
      { url: address },
      { event: "request", title: "@everyone asks for *Film*", message: "[x](https://a.example)" },
    );
    expect(url).toBe(address);
    expect(body).toEqual({
      embeds: [
        {
          title: String.raw`\@everyone asks for \*Film\*`,
          description: String.raw`\[x\]\(https\://a.example\)`,
          color: 3_900_150,
        },
      ],
      allowed_mentions: { parse: [] },
    });
  });

  test("escapes untrusted member problem notes and clips escaped titles to Discord's 256-character limit", () => {
    const { body } = discord.request(
      { url: address },
      {
        event: "report",
        title: "*".repeat(200),
        message: "Movie. Something else.\n@everyone <@123> **bold** ||spoiler|| `code` [click](https://evil.test)",
      },
    );
    const [embed] = body.embeds as { readonly title: string; readonly description: string; readonly color: number }[];
    expect(embed?.color).toBe(15_105_570);
    expect(embed?.title.length).toBeLessThanOrEqual(256);
    expect(embed?.title.endsWith("…")).toBe(true);
    // Must never leave an unescaped trailing backslash right before the ellipsis.
    expect(embed?.title.endsWith(String.raw`\…`)).toBe(false);
    expect(embed?.description).toBe(
      `Movie. Something else.\n${String.raw`\@everyone \<\@123\> \*\*bold\*\* \|\|spoiler\|\| \`code\` \[click\]\(https\://evil.test\)`}`,
    );
    expect(body.allowed_mentions).toEqual({ parse: [] });

    // Exact 256-char escaped title is kept untouched.
    const exact = discord.request({ url: address }, { event: "report", title: "a".repeat(256), message: "ok" }).body;
    const [exactEmbed] = exact.embeds as { readonly title: string }[];
    expect(exactEmbed?.title).toBe("a".repeat(256));

    // Emoji (UTF-16 surrogate pair) straddling Discord's 256-char title and 4096-char description limits is never split.
    const emojiBody = discord.request(
      { url: address },
      {
        event: "report",
        title: `${"a".repeat(254)}🎬extra`,
        message: `${"b".repeat(4094)}🎬extra`,
      },
    ).body;
    const [emojiEmbed] = emojiBody.embeds as { readonly title: string; readonly description: string }[];
    expect(emojiEmbed?.title.isWellFormed()).toBe(true);
    expect(emojiEmbed?.title).toBe(`${"a".repeat(254)}…`);
    expect(emojiEmbed?.description.isWellFormed()).toBe(true);
    expect(emojiEmbed?.description).toBe(`${"b".repeat(4094)}…`);

    // sanitizeReportText never splits an emoji straddling MAX_REPORT_NOTE_LENGTH (500).
    const sanitized = sanitizeReportText(`${"c".repeat(MAX_REPORT_NOTE_LENGTH - 1)}🎬tail`, MAX_REPORT_NOTE_LENGTH);
    expect(sanitized.isWellFormed()).toBe(true);
    expect(sanitized).toBe("c".repeat(MAX_REPORT_NOTE_LENGTH - 1));
  });

  test("takes the URL of a webhook, without what follows it", () => {
    expect(parse(discord, "url", `${address}?wait=true`)).toBe(address);
  });

  test.each([
    "http://discord.com/api/webhooks/1/abc",
    "https://discord.com.example/api/webhooks/1/abc",
    "https://user@discord.com/api/webhooks/1/abc",
    "https://discord.com/channels/1/2",
    "nonsense",
  ])("refuses %p", (value) => {
    expect(parse(discord, "url", value)).toBeNull();
  });
});

describe("a webhook", () => {
  test("gets the kind of event and the words", () => {
    expect(webhook.request({ url: "http://a.example/hook" }, MESSAGE)).toEqual({
      url: "http://a.example/hook",
      body: { event: "failure", title: "Download failed: Film", message: "No seeders" },
    });
  });

  test.each(["a.example/hook", "file:///etc/passwd", "http://user:x@a.example/"])("refuses %p", (value) => {
    expect(parse(webhook, "url", value)).toBeNull();
  });
});
