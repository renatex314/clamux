/**
 * API list prices, used to put a dollar figure on what a session read and wrote. A subscription does not bill per
 * token, but these prices are the best public proxy for how much of the usage limit a request consumed: they weigh
 * cache reads, cache writes and output the same way the models' costs do.
 *
 * Prices in USD per million tokens. The first pattern that matches the model id wins.
 */
export interface Price {
  input: number;
  output: number;
  /** 5-minute cache write. */
  cw5m: number;
  /** 1-hour cache write. */
  cw1h: number;
  cacheRead: number;
}

const p = (input: number, output: number, cacheRead = input * 0.1): Price => ({
  input, output, cw5m: input * 1.25, cw1h: input * 2, cacheRead,
});

const TABLE: Array<[RegExp, Price]> = [
  [/fable-5-2|mythos-5-2/, { input: 8, output: 40, cw5m: 10, cw1h: 16, cacheRead: 0.2 }],
  [/fable-5-1|mythos-5-1/, p(10, 50, 0.25)],
  [/fable-5|mythos-5/, p(10, 50, 1)],
  [/opus-5-5/, { input: 4, output: 20, cw5m: 5, cw1h: 8, cacheRead: 0.2 }],
  [/opus-5/, p(5, 25)],
  [/opus-4-[5-9]/, p(5, 25)],
  [/opus-4|opus-3|claude-3-opus/, p(15, 75)],
  [/sonnet-5-5/, p(2, 10, 0.1)],
  [/sonnet-5/, p(2, 10)],
  [/sonnet|claude-3-5-sonnet|claude-3-7-sonnet/, p(3, 15)],
  [/haiku-5-5/, p(0.1, 0.5)],
  [/haiku-4|haiku-3-5|claude-3-5-haiku/, p(1, 5)],
  [/haiku/, p(0.25, 1.25)],
];

/** Haiku 5.5 bills a prompt above 100K tokens on a second, higher rate card. */
const HAIKU55_LONG = p(0.5, 2.5);

/** Fallback for a model this table does not know yet: priced like the current Sonnet. */
const UNKNOWN = p(2, 10, 0.1);

export function priceFor(model: string, promptTokens = 0): Price {
  const m = model.toLowerCase();
  if (/haiku-5-5/.test(m) && promptTokens > 100_000) return HAIKU55_LONG;
  for (const [re, price] of TABLE) if (re.test(m)) return price;
  return UNKNOWN;
}

/** Token counts of one API request, as Claude Code records them in the transcript. */
export interface Tokens {
  input: number;
  /** Cache writes; `cw1h` is the part of them written with a 1-hour TTL. */
  cacheWrite: number;
  cw1h: number;
  cacheRead: number;
  output: number;
}

export function costOf(model: string, t: Tokens): number {
  const prompt = t.input + t.cacheWrite + t.cacheRead;
  const pr = priceFor(model, prompt);
  const cw5m = Math.max(0, t.cacheWrite - t.cw1h);
  return (t.input * pr.input + cw5m * pr.cw5m + t.cw1h * pr.cw1h + t.cacheRead * pr.cacheRead + t.output * pr.output) / 1e6;
}

/** Short display name: "claude-opus-5-5-20260101" -> "opus-5-5". */
export function shortModel(model: string): string {
  const m = model.replace(/^(anthropic\.|global\.anthropic\.|us\.anthropic\.)/, "").replace(/^claude-/, "");
  return m.replace(/-\d{8}$/, "").replace(/@\d{8}$/, "").replace(/\[1m\]$/, "");
}
