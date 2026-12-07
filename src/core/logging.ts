import type { LogLevel } from "./config";

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  readonly debug: (message: string, fields?: LogFields) => void;
  readonly info: (message: string, fields?: LogFields) => void;
  readonly warn: (message: string, fields?: LogFields) => void;
  readonly error: (message: string, fields?: LogFields) => void;
}

export interface CreateLoggerOptions {
  readonly level: LogLevel;
  readonly sink?: (line: string) => void;
  readonly now?: () => Date;
}

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const defaultSink = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const defaultNow = (): Date => new Date();

function serializeError(error: Readonly<Error>): Record<string, unknown> {
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
}

function serializeFields(fields: LogFields): Record<string, unknown> {
  const serialized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    serialized[key] = value instanceof Error ? serializeError(value) : value;
  }
  return serialized;
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const { level, sink = defaultSink, now = defaultNow } = options;

  const write = (entryLevel: LogLevel, message: string, fields: LogFields = {}): void => {
    if (LEVEL_ORDER[entryLevel] < LEVEL_ORDER[level]) {
      return;
    }

    const entry = {
      ...serializeFields(fields),
      time: now().toISOString(),
      level: entryLevel,
      msg: message,
    };

    sink(JSON.stringify(entry));
  };

  return {
    debug: (message, fields): void => {
      write("debug", message, fields);
    },
    info: (message, fields): void => {
      write("info", message, fields);
    },
    warn: (message, fields): void => {
      write("warn", message, fields);
    },
    error: (message, fields): void => {
      write("error", message, fields);
    },
  };
}
