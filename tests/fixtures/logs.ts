export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseLogLine(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) {
    throw new Error("expected a JSON object log line");
  }
  return parsed;
}

export function firstLine(lines: readonly string[]): string {
  const [line] = lines;
  if (line === undefined) {
    throw new Error("expected a log line");
  }
  return line;
}

export function collectingSink(lines: string[]): (line: string) => void {
  return (line): void => {
    lines.push(line);
  };
}

export function discardLogLine(): void {
  // Log output is irrelevant in this test.
}
