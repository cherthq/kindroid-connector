/** Log only explicitly allowed primitive metadata; never forward provider payloads. */
export type Fields = Record<string, unknown>;
export interface Logger {
  info(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  error(event: string, fields?: Fields): void;
}
const ids = new Set(["binding_id", "call_id", "request_id"]);
const labels = new Set(["reason", "status", "kind", "error", "state"]);
export function redact(fields: Fields): Fields {
  const result: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (
      ids.has(key) &&
      typeof value === "string" &&
      /^[0-9a-f-]{36}$/i.test(value)
    )
      result[key] = value;
    else if (
      labels.has(key) &&
      typeof value === "string" &&
      /^[a-zA-Z_]{1,60}$/.test(value)
    )
      result[key] = value;
    else if (
      ["duration_ms", "connection_generation", "count", "turns", "interruptions", "thinking_cues", "kindroid_errors", "held_turns", "notices", "reply_audio_estimate_p50_ms", "reply_audio_estimate_p95_ms", "reply_audio_estimate_max_ms", "kindroid_first_response_p50_ms", "kindroid_first_response_p95_ms", "kindroid_first_response_max_ms", "kindroid_p50_ms", "kindroid_p95_ms", "kindroid_max_ms", "greeting_ms", "greeting_prepared"].includes(key) &&
      typeof value === "number" &&
      Number.isFinite(value)
    )
      result[key] = value;
  }
  return result;
}
export function createLogger(
  write: (line: string) => void = (line) => process.stdout.write(line + "\n"),
): Logger {
  const emit = (level: string, event: string, fields: Fields = {}) =>
    write(
      JSON.stringify({
        at: new Date().toISOString(),
        level,
        event: /^[a-z_]{1,80}$/.test(event) ? event : "invalid_event",
        ...redact(fields),
      }),
    );
  return {
    info: (e, f) => emit("info", e, f),
    warn: (e, f) => emit("warn", e, f),
    error: (e, f) => emit("error", e, f),
  };
}
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
