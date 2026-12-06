/** Counts and timings of one call. Numbers only: a call record never holds a word of the conversation. */
export class CallMetrics {
  turns = 0;
  interruptions = 0;
  thinkingCues = 0;
  kindroidErrors = 0;
  /** Connector lines said on their own, such as the warning before the call's time runs out. */
  notices = 0;
  /** Turns cut short before their words went to Kindroid; those words went with the next turn. */
  heldTurns = 0;
  greetingMs: number | undefined;
  /** Whether the greeting played from audio made while the call was prepared (true) or was made live (false). */
  greetingPrepared: boolean | undefined;
  private readonly firstAudio: number[] = [];
  private readonly kindroid: number[] = [];
  private readonly firstKindroidResponse: number[] = [];

  /** From the end of the caller's speech to the first audio of the answer (connector estimate only; excludes greeting and cues). */
  addFirstAudio(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.firstAudio.push(ms);
  }

  /** Dispatch to the first speakable response, distinct from total stream duration. */
  addFirstKindroidResponse(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.firstKindroidResponse.push(ms);
  }

  addKindroid(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.kindroid.push(ms);
  }

  toRecord(): Record<string, number> {
    const out: Record<string, number> = {
      turns: this.turns, interruptions: this.interruptions, thinking_cues: this.thinkingCues, kindroid_errors: this.kindroidErrors,
      held_turns: this.heldTurns, notices: this.notices,
    };
    if (this.firstAudio.length) {
      out.reply_audio_estimate_p50_ms = Math.round(percentile(this.firstAudio, 50));
      out.reply_audio_estimate_p95_ms = Math.round(percentile(this.firstAudio, 95));
      out.reply_audio_estimate_max_ms = Math.round(Math.max(...this.firstAudio));
    }
    if (this.firstKindroidResponse.length) {
      out.kindroid_first_response_p50_ms = Math.round(percentile(this.firstKindroidResponse, 50));
      out.kindroid_first_response_p95_ms = Math.round(percentile(this.firstKindroidResponse, 95));
      out.kindroid_first_response_max_ms = Math.round(Math.max(...this.firstKindroidResponse));
    }
    if (this.kindroid.length) {
      out.kindroid_p50_ms = Math.round(percentile(this.kindroid, 50));
      out.kindroid_p95_ms = Math.round(percentile(this.kindroid, 95));
      out.kindroid_max_ms = Math.round(Math.max(...this.kindroid));
    }
    if (this.greetingMs !== undefined) out.greeting_ms = Math.round(this.greetingMs);
    if (this.greetingPrepared !== undefined) out.greeting_prepared = this.greetingPrepared ? 1 : 0;
    return out;
  }
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}
