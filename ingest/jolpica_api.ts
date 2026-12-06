import type { z } from 'zod';

export const JOLPICA_API_BASE_URL = 'https://api.jolpi.ca';

// Jolpica sits behind Cloudflare, which tends to block anonymous clients such as Node's
// default "node" user agent from cloud IP ranges. Identify ourselves explicitly.
export const JOLPICA_USER_AGENT = 'RaceRewind/1.0 (+https://racerewind.org; https://github.com/PhilippKuhnhardt/race-rewind)';

export const JOLPICA_HEADERS = {
  accept: 'application/json',
  'user-agent': JOLPICA_USER_AGENT,
} as const;

export type JolpicaFetchOptions = {
  baseUrl?: string;
  requestBudget?: number;
  minDelayMs?: number;
  /** How often a 429 is retried after waiting out its Retry-After. */
  maxRateLimitRetries?: number;
  /** Longest Retry-After the client is willing to wait for, in seconds. */
  maxRetryAfterSeconds?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class JolpicaRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JolpicaRateLimitError';
  }
}

export class JolpicaRequestBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JolpicaRequestBudgetError';
  }
}

export class JolpicaClient {
  private readonly baseUrl: string;
  private readonly requestBudget: number;
  private readonly minDelayMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly maxRetryAfterSeconds: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private lastRequestAt = 0;
  private used = 0;
  rateLimited = false;

  constructor(options: JolpicaFetchOptions = {}) {
    this.baseUrl = options.baseUrl ?? JOLPICA_API_BASE_URL;
    this.requestBudget = options.requestBudget ?? 250;
    this.minDelayMs = options.minDelayMs ?? 500;
    this.maxRateLimitRetries = options.maxRateLimitRetries ?? 2;
    this.maxRetryAfterSeconds = options.maxRetryAfterSeconds ?? 90;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  }

  get requestsUsed() {
    return this.used;
  }

  async getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    let response = await this.request(url);

    // Jolpica throttles bursts with a short Retry-After. Waiting it out keeps a
    // run going instead of abandoning every round after the throttled one.
    for (let attempt = 0; response.status === 429; attempt++) {
      this.rateLimited = true;
      const retryAfter = response.headers.get('retry-after');
      const waitSeconds = retryAfter == null ? NaN : Number(retryAfter);
      if (attempt >= this.maxRateLimitRetries || !Number.isFinite(waitSeconds) || waitSeconds > this.maxRetryAfterSeconds) {
        throw new JolpicaRateLimitError(
          retryAfter
            ? `Jolpica API rate-limited request; retry after ${retryAfter}`
            : 'Jolpica API rate-limited request',
        );
      }
      console.warn(`Jolpica API rate-limited request; waiting ${waitSeconds}s before retrying (${url})`);
      await this.sleep(Math.max(waitSeconds, 1) * 1000);
      response = await this.request(url);
    }

    if (!response.ok) {
      throw new Error(`Jolpica API request failed: ${response.status} ${response.statusText} (${url})`);
    }

    const result = schema.safeParse(await response.json());
    if (!result.success) {
      const issues = result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ');
      throw new Error(`Jolpica API contract violation (${url}): ${issues}`);
    }
    return result.data;
  }

  private async request(url: string): Promise<Response> {
    if (this.used >= this.requestBudget) {
      throw new JolpicaRequestBudgetError(`Jolpica API request budget exhausted (${this.requestBudget})`);
    }

    const elapsed = this.now() - this.lastRequestAt;
    if (this.lastRequestAt > 0 && elapsed < this.minDelayMs) {
      await this.sleep(this.minDelayMs - elapsed);
    }

    this.used += 1;
    this.lastRequestAt = this.now();
    return this.fetchImpl(url, { headers: JOLPICA_HEADERS });
  }
}

export function deterministicNegativeId(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return -((hash >>> 0) % 2_000_000_000 + 1);
}
