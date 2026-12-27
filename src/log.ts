let secret = "";

/** Fetch errors can carry the full request URL, which holds the bot token. */
export function hideInLogs(token: string): void {
  secret = token;
}

function describe(value: unknown): string {
  const text = value instanceof Error ? `${value.name}: ${value.message}` : String(value);
  return secret ? text.replaceAll(secret, "<token>") : text;
}

function write(level: string, parts: unknown[]): void {
  console.log(`${new Date().toISOString()} ${level} ${parts.map(describe).join(" ")}`);
}

export const log = {
  info: (...parts: unknown[]) => write("INFO", parts),
  error: (...parts: unknown[]) => write("ERROR", parts),
};
