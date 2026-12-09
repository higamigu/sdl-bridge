export const LOG_LEVELS = ["silent", "error", "warn", "info", "debug"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Logger {
  error(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}

export interface LogSink {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

function formatValue(value: unknown): string {
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatMessage(message: string, args: unknown[]): string {
  if (args.length === 0) {
    return message;
  }
  return `${message} ${args.map(formatValue).join(" ")}`;
}

/** Create a leveled logger, or pass an existing logger through unchanged. */
export function createLogger(
  level: LogLevel | Logger = "info",
  sink: LogSink = console,
): Logger {
  if (typeof level !== "string") {
    return level;
  }

  const threshold = LEVEL_RANK[level];
  return {
    error(message, ...args) {
      if (threshold >= LEVEL_RANK.error) {
        sink.error(formatMessage(message, args));
      }
    },
    warn(message, ...args) {
      if (threshold >= LEVEL_RANK.warn) {
        sink.warn(formatMessage(message, args));
      }
    },
    info(message, ...args) {
      if (threshold >= LEVEL_RANK.info) {
        sink.log(formatMessage(message, args));
      }
    },
    debug(message, ...args) {
      if (threshold >= LEVEL_RANK.debug) {
        sink.log(formatMessage(message, args));
      }
    },
  };
}
