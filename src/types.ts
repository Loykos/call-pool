import type { Dispatcher, Pool, ProxyAgent } from "undici";
import type { TransportFactory } from "./transports/transport.js";

type Letter = "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m" | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z";

/**
 * A status of your own returned by `resolveStatus`: lowercase letters, digits,
 * `-` or `_`, starting with a letter (e.g. "blocked"). Always a failure.
 */
export type NamedStatus = `${Letter}${string}`;

/** HTTP failures, or named statuses of your own, eligible for retry or circuit breaking. */
export type StatusCodeSelector = number | "4xx" | "5xx" | NamedStatus;

/** What `resolveStatus` sees: the response as received, body read but not parsed. */
export interface ResolvableResponse {
    /** HTTP status code of the response */
    status: number;
    /** Response headers (Set-Cookie is redacted) */
    headers: Record<string, string | string[] | undefined>;
    /** Text, or bytes for a binary response: never parsed, so bad JSON cannot fail the resolver */
    body: string | Buffer;
}

/**
 * Status the policies see in place of the real one. A number (100-599)
 * replaces it: below 400 succeeds, from 400 fails. A {@link NamedStatus}
 * always fails and is matched only by the `codes` that list it. `undefined`
 * keeps the real status.
 */
export type ResolveStatus = (response: ResolvableResponse) => number | NamedStatus | undefined;

/** Native constructor options. `uri` selects Undici ProxyAgent instead of Pool. */
export type NetworkOptions = (Pool.Options & { uri?: never }) | ProxyAgent.Options;

export interface CallPoolOptions {
    /** Base URL for all requests (e.g. "https://api.example.com") */
    baseUrl: string;

    /** Maximum concurrent logical requests (independent of network.connections). */
    concurrency?: {
        limit?: number; // Default: 1
    };

    /** Static Configuration (Contractual Rate Limit) */
    rateLimit?: {
        /** Apply spacing and quota. Default: false */
        enabled?: boolean;
        /** Minimum time between requests. If "auto", requires `quota`. */
        minTime?: number | "auto";
        /** Defined quota (e.g. 100 req / 60000ms) */
        quota?: { max: number; window: number };
    };

    /** * Dynamic Configuration (Adaptive Throttling / Network Awareness).
     * Manages CONCURRENCY based on actual server latency.
     */
    adaptive?: {
        /** Enables dynamic throttling. Default: false */
        enabled?: boolean;

        /**
         * true: Measures TTFB (Time To First Byte) and updates the controller as
         * soon as non-error response headers arrive, before reading the body.
         * That sample is retained even if the later body download fails.
         * false: Updates the controller after the complete body download.
         * Default: true
         */
        useTTFB?: boolean;

        /**
         * Duration threshold (ms). Requests faster than this are read as a
         * "server has headroom" signal and trigger a concurrency increase.
         * They are excluded from the baseline so cache hits can't corrupt it.
         * Default: 100ms
         */
        ignoreBelow?: number;

        /**
         * Congestion threshold multiplier. If latency > baseline * congestionRatio,
         * the request counts as congestion and (after `breachLimit` confirmations)
         * concurrency is reduced.
         * Default: 2.0
         */
        congestionRatio?: number;

        /**
         * How many consecutive times congestion must be detected before slowing down.
         * Filters outliers (e.g. GC spikes or isolated packet loss).
         * Default: 2
         */
        breachLimit?: number;

        /** [AIMD] Additive Increase: How many CONNECTIONS to add in recovery. Default: 1 */
        increaseStep?: number;

        /** [AIMD] Multiplicative Decrease: Reduction factor (0-1) for concurrency in congestion. Default: 0.9 */
        decreaseFactor?: number;

        /** Lower bound for concurrency. The algorithm will never go below this. Default: 1 */
        minConcurrency?: number;

        /**
         * Starting concurrency for the adaptive algorithm (slow-start).
         * Must be between `minConcurrency` and `concurrency.limit`.
         * Default: `concurrency.limit`
         */
        initialConcurrency?: number;

        /**
         * Reduces concurrency on 429 and holds recovery for successful responses.
         * Requires adaptive.enabled. Does not pause the pool: use circuitBreaker.
         * Default: false; true uses RateLimitSignalOptions defaults.
         */
        rateLimitSignal?: boolean | RateLimitSignalOptions;
    };

    /** Default total budget in ms, from submission including queue and retries.
     * Positive and finite; omitted means unlimited. Overridable per request.
     */
    maxElapsedTime?: number;

    /** Default target request headers; per-request headers override these. */
    defaultHeaders?: Record<string, string>;

    /**
     * Runs on every response, successful or not, before the pool decides its
     * outcome: success or failure, retry, circuit breaker and rate-limit signal
     * all see the resolved status. Overridable per request.
     */
    resolveStatus?: ResolveStatus;

    /** Reactive failure policy, independent of adaptive throttling. */
    retry?: {
        /** Total HTTP attempts including the first. Default: 3 */
        maxAttempts?: number;
        /** Replaces the default [403, 408, 429, "5xx"]. [] disables HTTP retries. */
        codes?: readonly StatusCodeSelector[];
        /** Retry transport failures (never cancellation or invalid arguments). Default: true */
        networkErrors?: boolean;
        /** Initial fallback wait in ms when Retry-After is absent/invalid. Default: 1000 */
        delay?: number;
        /** Fallback multiplier per retry. Default: 2 */
        factor?: number;
        /** Maximum fallback wait in ms, for retries. Default: 60000 */
        maxDelay?: number;
        /** Maximum wait in ms honored from a valid Retry-After. Default: 60000 */
        maxRetryAfter?: number;
        /**
         * Which retries recreate the transport's connection first (a new
         * client, socket and TLS session), through its `reconnect()`. With a
         * proxy that gives a new IP to a new connection or session, this rotates
         * the IP; with a fixed proxy or none, only the connection changes.
         * Disabled by default: every retry reuses the current connection (a
         * slow server). A failure episode reconnects once: attempts sent on a
         * connection already replaced retry on the current one.
         */
        reconnect?: ReconnectOptions;
    };

    /** Pool-wide HTTP failure protection; open circuits retain waiting work. */
    circuitBreaker?: CircuitBreakerOptions;

    /**
     * How requests reach the host: connections, proxy, TLS, redirects and the
     * classification of transport errors. The pool keeps pacing, retries,
     * circuit breaker, status resolution and deadlines whatever the transport.
     * Default: `undiciTransport()`. Built-ins: `undiciTransport`,
     * `fetchTransport` (any Fetch API client) and `impitTransport` from
     * `call-pool/impit` (browser fingerprints).
     */
    transport?: TransportFactory;

    /**
     * Native Undici Pool.Options or ProxyAgent.Options, overriding pool defaults.
     * Request-specific options belong in request(). Proxy headers are proxy-only.
     * Cannot be combined with `transport`.
     * @deprecated Since 0.10: use `transport: undiciTransport({ network })`. Removed in 1.0.
     */
    network?: NetworkOptions;
}

/** `retry.reconnect`: the failures that move the retry to a new connection. */
export interface ReconnectOptions {
    /** Default: false */
    enabled?: boolean;
    /**
     * Statuses that reconnect; `retry.codes` must retry each of them.
     * Default: [403, 429], limited to those `retry.codes` retries.
     */
    codes?: readonly StatusCodeSelector[];
    /** Transport errors (timeouts, resets, refused tunnels) reconnect too; requires `retry.networkErrors`. Default: false */
    networkErrors?: boolean;
    /** Called once per new connection, before the retry; an error it throws is ignored. */
    onReconnect?(context: ReconnectContext): void;
}

/** The failure that opened a new connection. */
export interface ReconnectContext {
    /** 1-based number of the failed attempt. */
    attempt: number;
    /** HTTP or resolved status (403, "blocked"); undefined for a transport error. */
    status?: number | string;
    error: unknown;
    /** Connections opened so far by the pool, this one included. */
    reconnects: number;
}

export type CircuitBreakerState = "disabled" | "closed" | "open" | "half-open";

export interface CircuitBreakerOptions {
    /** Default: false. Waiting never consumes HTTP attempts. */
    enabled?: boolean;
    /** Replaces [403, 429, 503]. Independent of retry.codes; overlap is allowed. */
    codes?: readonly StatusCodeSelector[];
    /** Consecutive matching HTTP failures across attempts in the pool. Default: 3 */
    failureThreshold?: number;
    halfOpen?: {
        /** Wait in ms before probes when Retry-After is missing/invalid. Default: 10000 */
        after?: number;
        /** Independent cap for the server's Retry-After wait in ms. Default: 60000 */
        maxRetryAfter?: number;
        /** Maximum simultaneous probe attempts. Default: 1 */
        maxConcurrent?: number;
        /** Completed successful probes required to close the circuit. Default: 2 */
        successThreshold?: number;
    };
}

/**
 * How a 429 steers an adaptive pool. One rate-limit episode — the 429 and
 * every other 429 received before its wait is over — counts once: the
 * requests already in flight when the server starts refusing must not drive
 * the concurrency to its floor all together.
 */
export interface RateLimitSignalOptions {
    /**
     * Multiplicative decrease applied to concurrency once per episode, never
     * below `adaptive.minConcurrency` and always at least one slot.
     * Must be greater than 0 and less than 1. Default: 0.5
     */
    decreaseFactor?: number;

    /**
     * Successful responses required after the last 429 before the controller
     * may grow concurrency again. A non-negative integer. Default: 10
     */
    recoveryAfter?: number;
}

/**
 * The Undici fields are a passthrough for `undiciTransport`; other transports ignore them.
 * `throwOnError` is excluded from the undici passthrough: undici would reject
 * with its own ResponseStatusCodeError before the pool's error/retry policy
 * runs, silently retrying non-retryable 4xx responses.
 */
export interface RequestOptions extends Omit<Dispatcher.RequestOptions, "origin" | "path" | "method" | "body" | "headers" | "signal" | "throwOnError"> {
    method?: Dispatcher.HttpMethod;
    priority?: number;
    /**
     * Budget of one attempt in ms, for any transport: Undici's `headersTimeout`
     * and `bodyTimeout` (which win when also set), the whole exchange for Fetch
     * clients. A timed-out attempt is retried as a transport error.
     */
    timeout?: number;
    /** Total budget from submission; overrides the pool default. Positive finite ms. */
    maxElapsedTime?: number;
    /** Overrides the pool's `resolveStatus` for this request. */
    resolveStatus?: ResolveStatus;
    body?: string | Buffer | Uint8Array | object | null;
    headers?: Record<string, string>;
    /**
     * Optional cancellation for the entire logical request: scheduler queue,
     * quota/minTime waits, HTTP/body download, and retry backoff. Rejections
     * preserve signal.reason; an aborted request is never retried.
     * Narrowed to AbortSignal only (undici also accepts a legacy EventEmitter
     * shape, but the retry loop's abort guards would not see it).
     */
    signal?: AbortSignal | null;

    /**
     * Shape of the resolved value. `"body"` (default) resolves with the parsed
     * body alone; `"raw"` resolves with a {@link CallPoolResponse} envelope
     * carrying status and headers as well. Error and retry semantics are
     * identical in both modes: 4xx/5xx still reject with CallPoolError.
     * Options typed as RequestOptions return T | CallPoolResponse<T> when
     * the response mode is not known at compile time.
     */
    response?: "body" | "raw";

    /**
     * Reads the response body as bytes whatever the server says it is.
     *
     * By default the shape is inferred from `Content-Type`, which leaves a
     * server that omits the header — or labels a picture as text — indistinct
     * from a textual response: the body is decoded as UTF-8 and the original
     * bytes are gone for good. A caller fetching an image, a PDF or any other
     * file knows better than the header does, and this flag says so. It also
     * suppresses the automatic JSON parsing, so `application/json` served to a
     * binary request resolves as a Buffer too.
     *
     * Error bodies (4xx/5xx) stay textual regardless: the message a failure
     * carries is meant to be read.
     */
    binary?: boolean;

    /**
     * Opt-in for reading Set-Cookie in a `"raw"` envelope. By default the
     * header is redacted everywhere so cookies can't leak through logged
     * responses; enabling this exposes it in the envelope of THIS request
     * only. Headers attached to CallPoolError stay redacted regardless.
     */
    exposeCookies?: boolean;
}

/** Resolved value of a request issued with `response: "raw"`. */
export interface CallPoolResponse<T = unknown> {
    /** HTTP status code of the final response */
    status: number;
    /** Successful status `resolveStatus` replaced the real one with; absent when it kept it */
    resolvedStatus?: number;
    /** Response headers (Set-Cookie is redacted unless `exposeCookies` is set) */
    headers: Record<string, string | string[] | undefined>;
    /**
     * Body, parsed with the same rules as the default mode (JSON/text/Buffer).
     * Empty HEAD/204/205/304 responses have an undefined body, or an empty
     * Buffer with binary: true. Use T = void or T | undefined as appropriate.
     */
    body: T;
}

/** Live snapshot of the pool's scheduling state; see {@link CallPool.getStats}. */
export interface CallPoolStats {
    /** Jobs waiting in the priority queue */
    queued: number;
    /** Jobs currently executing (a retrying request still occupies its slot) */
    running: number;
    /** Current concurrency limit (dynamically tuned when adaptive is enabled) */
    concurrency: number;
    /** Current circuit state, or disabled when not enabled. */
    circuitBreaker: CircuitBreakerState;
    /** Milliseconds before an open circuit admits probes; 0 in other states. */
    pausedFor: number;
    /** New connections opened by `retry.reconnect` since the pool started. */
    reconnects: number;
}
