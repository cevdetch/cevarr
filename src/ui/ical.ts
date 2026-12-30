/** A whole day in a calendar file (RFC 5545). Plain text throughout. */
export interface DayEvent {
  /** Stays the same for the same thing, so that a calendar app moves an entry instead of adding one. */
  readonly uid: string;
  /** YYYY-MM-DD. */
  readonly day: string;
  readonly summary: string;
  readonly url: string;
}

const LINE_BYTES = 75;

function escapeText(value: string): string {
  return value
    .replaceAll(/[\\;,]/gu, String.raw`\$&`)
    .replaceAll(/\r\n|[\r\n]/gu, String.raw`\n`)
    .replaceAll(/\p{Cc}/gu, "");
}

/** No line may be longer than 75 bytes; the rest goes on after a line break and a space. */
function fold(line: string): string {
  let folded = "";
  let length = 0;
  for (const character of line) {
    const bytes = Buffer.byteLength(character);
    if (length + bytes > LINE_BYTES) {
      folded += "\r\n ";
      length = 1;
    }
    folded += character;
    length += bytes;
  }
  return folded;
}

function utcStamp(date: Date): string {
  return date.toISOString().replaceAll(/[-:]|\.\d+/gu, "");
}

export function calendarFile(name: string, events: readonly DayEvent[], now: Date = new Date()): string {
  const stamp = utcStamp(now);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Cevarr//Calendar//EN",
    `X-WR-CALNAME:${escapeText(name)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
    "X-PUBLISHED-TTL:PT6H",
    ...events.flatMap(({ uid, day, summary, url }) => [
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${day.replaceAll("-", "")}`,
      `SUMMARY:${escapeText(summary)}`,
      `URL:${url}`,
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    ]),
    "END:VCALENDAR",
  ];
  return `${lines.map((line) => fold(line)).join("\r\n")}\r\n`;
}
