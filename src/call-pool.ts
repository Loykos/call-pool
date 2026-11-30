import { setTimeout as sleep } from "node:timers/promises";
import { CallPoolOptions, CallPoolResponse, CallPoolStats, StatusCodeSelector, RateLimitSignalOptions, ReconnectOptions, RequestOptions, ResolveStatus } from "./types.js";
import { CallPoolError, PoolClosedError } from "./errors.js";
import { RateGate } from "./rate-gate.js";
import { RequestScheduler } from "./scheduler.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { DEFAULT_RECONNECT_CODES, DEFAULT_RETRY_CODES, isNamedStatus, matchesCode, parseRetryAfter } from "./http-policy.js";
import { RequestDeadline } from "./request-deadline.js";
import { validateOptions, validateMaxElapsedTime, validateResolveStatus, validateTimeout } from "./validation.js";
import type { Transport } from "./transports/transport.js";
import { undiciTransport } from "./transports/undici.js";
import { untilAborted } from "./abort.js";

/** Per-request options left after the pool-level keys are extracted. */
type TransportOptions = Omit<RequestOptions, "priority" | "response" | "exposeCookies" | "maxElapsedTime" | "resolveStatus">;

type ResponseHeaders = Record<string, string | string[] | undefined>;

const RATE_LIMIT_SIGNAL_DEFAULTS: Required<RateLimitSignalOptions> = { decreaseFactor: 0.5, recoveryAfter: 10 };

export class CallPool {
    /** How requests reach the host: `options.transport`, Undici by default. */
    private client: Transport;
    private baseUrl: URL;
    private scheduler: RequestScheduler;
    private rateGate: RateGate | null;

    // Runtime Config
    private maxAttempts: number;
    private retryDelay: number;
    private retryFactor: number;
    private maxRetryAfter: number;
    private maxElapsedTime: number | undefined;
    private maxDelay: number;
    private retryCodes: readonly StatusCodeSelector[];
    private breaker: CircuitBreaker | undefined;
    private retryNetworkErrors: boolean;
    private reconnectEnabled: boolean;
    private reconnectCodes: readonly StatusCodeSelector[];
    private reconnectNetworkErrors: boolean;
    private onReconnect: ReconnectOptions["onReconnect"];
    private defaultHeaders: Record<string, string>;
    private resolveStatus: ResolveStatus | undefined;

    // Adaptive Config (Flattened for perf)
    private adaptiveEnabled: boolean;
    private useTTFB: boolean;
    private adaptiveIgnoreBelow: number;
    private congestionRatio: number;
    private breachLimit: number;
    private increaseStep: number;
    private decreaseFactor: number;

    // Optional adaptive concurrency feedback, independent of retry/circuit selectors.
    private rateLimitSignal: Required<RateLimitSignalOptions> | null;

    // Adaptive Bounds
    private minConcurrency: number;
    private maxConcurrency: number; // Initialized to concurrency.limit

    // Tuning Config
    private readonly tuningDebounce = 250;
    private readonly emaAlpha = 0.2;

    // Adaptive State
    private lastSettingsUpdate: number = -Infinity;
    private pendingUpdateTimer: NodeJS.Timeout | null = null;
    private avgLatency: number = 0;
    private congestionHits: number = 0;
    /** End of the current rate-limit episode (performance.now() timebase) */
    private rateLimitedUntil: number = -Infinity;
    /** Successes still required after the last 429 before concurrency may grow */
    private rateLimitHold: number = 0;

    // Connection State: bumped by every reconnection, so the failures of attempts
    // sent on a replaced connection do not open another one.
    private connection = 0;
    private reconnects = 0;

    // Limiter State
    private currentConcurrency: number;
    private closePromise: Promise<void> | null = null;

    /**
     * Creates a pool bound to a single base URL. Validates `options` synchronously
     * before any socket or limiter is created. Transport options are validated by
     * the transport: Undici's sometimes lazily, on the first request.
     *
     * @param options - Pool configuration; see {@link CallPoolOptions}.
     * @throws {Error} When `options` fails validation (e.g. missing/invalid `baseUrl`,
     * inconsistent adaptive bounds, or `rateLimit.minTime: "auto"` without `quota`).
     */
    constructor(options: CallPoolOptions) {
        validateOptions(options);

        const concurrencyLimit = options.concurrency?.limit ?? 1;
        const rateOpts = options.rateLimit?.enabled ? options.rateLimit : undefined;
        const adaptOpts = options.adaptive;

        // --- 1. ADAPTIVE CONFIGURATION ---
        this.adaptiveEnabled = adaptOpts?.enabled ?? false;
        this.useTTFB = adaptOpts?.useTTFB ?? true;
        this.adaptiveIgnoreBelow = adaptOpts?.ignoreBelow ?? 100;
        this.congestionRatio = adaptOpts?.congestionRatio ?? 2.0;
        this.breachLimit = adaptOpts?.breachLimit ?? 2;
        this.increaseStep = adaptOpts?.increaseStep ?? 1;
        this.decreaseFactor = adaptOpts?.decreaseFactor ?? 0.9;
        this.rateLimitSignal = this.resolveRateLimitSignal(adaptOpts);

        // Adaptive Bounds Setup (validation guarantees 1 <= minConcurrency <= limit)
        this.minConcurrency = adaptOpts?.minConcurrency ?? 1;
        this.maxConcurrency = concurrencyLimit;

        // --- 2. NETWORK & RETRY CONFIGURATION ---
        this.defaultHeaders = options.defaultHeaders ?? {};
        this.resolveStatus = options.resolveStatus;

        this.maxAttempts = options.retry?.maxAttempts ?? 3;
        this.retryDelay = options.retry?.delay ?? 1000;
        this.retryFactor = options.retry?.factor ?? 2;
        this.maxRetryAfter = options.retry?.maxRetryAfter ?? 60_000;
        this.maxElapsedTime = options.maxElapsedTime;
        this.maxDelay = options.retry?.maxDelay ?? 60_000;
        this.retryCodes = [...(options.retry?.codes ?? DEFAULT_RETRY_CODES)];
        this.breaker = options.circuitBreaker?.enabled ? new CircuitBreaker(options.circuitBreaker) : undefined;
        this.retryNetworkErrors = options.retry?.networkErrors ?? true;
        const reconnect = options.retry?.reconnect;
        this.reconnectEnabled = reconnect?.enabled ?? false;
        // The default codes follow the retry policy; explicit ones were validated against it
        const reconnectCodes = reconnect?.codes ?? DEFAULT_RECONNECT_CODES.filter(code => matchesCode(code, this.retryCodes));
        this.reconnectCodes = this.reconnectEnabled ? [...reconnectCodes] : [];
        this.reconnectNetworkErrors = this.reconnectEnabled && (reconnect?.networkErrors ?? false);
        this.onReconnect = reconnect?.onReconnect;

        // --- 3. CONCURRENCY SETUP ---
        // Adaptive pools may slow-start from initialConcurrency; otherwise
        // start at the maximum.
        this.currentConcurrency = this.adaptiveEnabled ? (adaptOpts?.initialConcurrency ?? this.maxConcurrency) : this.maxConcurrency;

        // --- 4. SETUP TRANSPORT & SCHEDULER ---
        this.baseUrl = new URL(options.baseUrl);
        const transport = options.transport ?? undiciTransport({ network: options.network });
        this.client = transport({ origin: this.baseUrl.origin, connections: concurrencyLimit });
        this.assertCanReconnect();
        this.scheduler = new RequestScheduler({ maxConcurrent: this.currentConcurrency });
        const minTime = this.computeBaseMinTime(rateOpts);
        // The gate admits circuit probes atomically with quota/spacing, so it
        // also exists for a breaker without contractual rate limits.
        const needsGate = minTime > 0 || rateOpts?.quota || this.breaker;
        this.rateGate = needsGate ? new RateGate({ minTime, quota: rateOpts?.quota, breaker: this.breaker }) : null;
    }

    /** A transport that cannot open a new connection makes `retry.reconnect` a configuration error, caught here. */
    private assertCanReconnect(): void {
        if (this.client.reconnect) return;
        const message = "rotate" in this.client
            ? "[CallPool] 'Transport.rotate' was replaced by 'Transport.reconnect' in 0.11 (see migration notes)"
            : this.reconnectEnabled
                ? "[CallPool] 'retry.reconnect' needs a transport that can reconnect: undiciTransport, impitTransport or fetchTransport with a factory"
                : undefined;
        if (!message) return;
        void this.client.close().catch(() => undefined);
        throw new Error(message);
    }

    private resolveRateLimitSignal(adaptOpts: CallPoolOptions["adaptive"]): Required<RateLimitSignalOptions> | null {
        const signal = adaptOpts?.rateLimitSignal;
        if (!this.adaptiveEnabled || !signal) return null;
        return { ...RATE_LIMIT_SIGNAL_DEFAULTS, ...(signal === true ? {} : signal) };
    }

    private computeBaseMinTime(rateOpts: CallPoolOptions["rateLimit"]): number {
        if (rateOpts?.minTime !== "auto") return rateOpts?.minTime ?? 0;
        if (!rateOpts.quota) throw new Error("[CallPool] 'auto' requires 'quota'");
        return Math.ceil(rateOpts.quota.window / rateOpts.quota.max);
    }

    /**
     * Schedules an HTTP request through the pool's concurrency/rate limiter, with
     * automatic retries on transient failures.
     *
     * Resolves with the response body parsed as JSON when the response's
     * `Content-Type` is `application/json` or has a `+json` suffix (case-insensitive),
     * as a string for textual content, or as a byte-preserving Buffer for binary
     * content. Empty HEAD/204/205/304 responses resolve with undefined unless
     * `binary: true` requests an empty Buffer.
     * HTTP failures (4xx/5xx) reject with {@link CallPoolError}; retryable failures
     * (403, 408, 429, 5xx by default) are retried up to `retry.maxAttempts`, honoring
     * a capped `Retry-After` wait on HTTP failures. Network-level errors (DNS, connection reset,
     * timeouts) propagate unchanged.
     * `maxElapsedTime` optionally bounds the whole logical request from
     * submission, including queue time, and rejects with CallPoolTimeoutError
     * if that deadline expires or a known wait cannot fit the remaining budget.
     *
     * @param path - Request path, appended to `baseUrl`.
     * @param options - Per-request overrides. `signal` aborts the request, including
     * queue, quota/minTime and retry waits. `priority` (0-9, default 5) sets scheduling order in
     * the limiter's queue; lower values run first. `response: "raw"` resolves with a
     * `{ status, headers, body }` envelope instead of the bare body, with the same
     * error/retry semantics; `exposeCookies` additionally reveals Set-Cookie there.
     * `binary: true` reads the body as bytes whatever `Content-Type` says, for
     * servers that omit or misreport it.
     * @throws {CallPoolError} On a non-retryable HTTP failure, or after retries are exhausted.
     * @throws {Error} If `priority` is not an integer between 0 and 9.
     */
    public async request<T = unknown>(path: string, options?: RequestOptions & { response?: "body" }): Promise<T>;
    public async request<T = unknown>(path: string, options: RequestOptions & { response: "raw" }): Promise<CallPoolResponse<T>>;
    public async request<T = unknown>(path: string, options?: RequestOptions): Promise<T | CallPoolResponse<T>>;
    public async request<T = unknown>(path: string, options: RequestOptions = {}): Promise<T | CallPoolResponse<T>> {
        const { priority = 5, response = "body", exposeCookies = false, maxElapsedTime = this.maxElapsedTime, resolveStatus = this.resolveStatus, ...reqOpts } = options;
        if (!Number.isInteger(priority) || priority < 0 || priority > 9) {
            throw new Error("[CallPool] 'priority' must be an integer between 0 and 9");
        }
        if (this.closePromise) throw new PoolClosedError();
        validateMaxElapsedTime(maxElapsedTime);
        validateTimeout(reqOpts.timeout);
        validateResolveStatus(resolveStatus, "resolveStatus");
        const callerSignal = reqOpts.signal instanceof AbortSignal ? reqOpts.signal : undefined;
        const deadline = maxElapsedTime === undefined ? undefined : new RequestDeadline(maxElapsedTime, callerSignal);
        const signal = deadline?.signal ?? callerSignal;
        try {
            // A pool already paused beyond this request's budget cannot serve
            // it: do not add another job behind the blocked scheduler slots.
            deadline?.assertCanWait(this.rateGate?.pausedFor() ?? 0);
            const transportOptions = deadline ? { ...reqOpts, signal } : reqOpts;
            const job = this.scheduler.schedule(priority, () => this.executeWithRetry<T>(path, transportOptions, exposeCookies, resolveStatus, deadline), signal);
            // The caller settles at its abort; the job keeps its slot, and close(),
            // until the transport settles: a client may not stop a request at once (impit).
            const envelope = await untilAborted(job, signal);
            return response === "raw" ? envelope : envelope.body;
        } finally {
            deadline?.dispose();
        }
    }

    private async executeWithRetry<T>(path: string, reqOpts: TransportOptions, exposeCookies: boolean, resolveStatus: ResolveStatus | undefined, deadline?: RequestDeadline): Promise<CallPoolResponse<T>> {
        const signal = reqOpts.signal instanceof AbortSignal ? reqOpts.signal : undefined;
        let delay = Math.min(this.retryDelay, this.maxDelay);
        /** The connection the last attempt was sent on. */
        const sent = { connection: this.connection };

        // Retry waits happen INSIDE the scheduler slot: a retrying logical job
        // keeps occupying its concurrency slot, which acts as natural backpressure.
        for (let attempt = 1; ; attempt++) {
            signal?.throwIfAborted();
            deadline?.assertCanWait(this.rateGate?.pausedFor() ?? 0);

            try {
                const response = await this.executeOnce<T>(path, reqOpts, exposeCookies, resolveStatus, sent, deadline);
                signal?.throwIfAborted();
                deadline?.assertCanWait(0);
                return response;
            } catch (err) {
                // Undici and timers can wrap abort errors. Preserve the caller's
                // reason consistently, including non-Error values and null.
                signal?.throwIfAborted();
                // Circuit feedback was already recorded before deciding to retry.
                // A resolved status stands for the real one, a resolved 429 included.
                if (err instanceof CallPoolError && (err.resolvedStatus ?? err.statusCode) === 429) {
                    this.onRateLimited(err.retryAfterMs ?? delay);
                }
                const retryable = this.isRetryableError(err);
                if (!retryable || attempt >= this.maxAttempts) throw err;
                // A stalled reconnection must not outlive the caller's signal or maxElapsedTime
                await untilAborted(this.reconnectAfter(err, attempt, sent.connection), signal);

                // An HTTP failure may carry a capped Retry-After wait, honored
                // as-is instead of stacking the backoff delay on top of it.
                const waitMs = err instanceof CallPoolError && err.retryAfterMs !== undefined ? err.retryAfterMs : delay;
                // The circuit may require a longer wait than this request's retry.
                // Neither policy resets the total budget.
                deadline?.assertCanWait(Math.max(waitMs, this.rateGate?.pausedFor() ?? 0), err);
                delay = Math.min(delay * this.retryFactor, this.maxDelay);
                // Abort resolves the wait instead of throwing: the loop's next
                // iteration rethrows signal.reason, preserving the abort cause.
                // Node timers overflow beyond 2^31-1 ms; chunk long user waits.
                const waitUntil = performance.now() + waitMs;
                let remaining = waitMs;
                while (remaining > 0 && !signal?.aborted) {
                    await sleep(Math.min(remaining, 2_147_483_647), undefined, { signal }).catch(() => {});
                    remaining = waitUntil - performance.now();
                }
            }
        }
    }

    /**
     * Opens a new connection when `retry.reconnect` selects the failure and the
     * attempt went out on the current connection: the other failures of the
     * same episode were sent on the replaced one, and retry on the new one.
     */
    private reconnectAfter(err: unknown, attempt: number, connection: number): void | Promise<void> {
        const status = err instanceof CallPoolError ? err.resolvedStatus ?? err.statusCode : undefined;
        const selected = err instanceof CallPoolError
            ? status !== undefined && matchesCode(status, this.reconnectCodes)
            : this.reconnectNetworkErrors;
        if (!selected || connection !== this.connection) return;
        this.connection++;
        this.reconnects++;
        try {
            this.onReconnect?.({ attempt, status, error: err, reconnects: this.reconnects });
        } catch {
            // A logging hook never fails the request it reports
        }
        return this.client.reconnect!();
    }

    private isRetryableError(err: unknown): boolean {
        if (err instanceof CallPoolError) return err.retryable;
        if (err instanceof PoolClosedError) return false;
        if (this.client.isFatal?.(err)) return false;
        return this.retryNetworkErrors;
    }

    private async executeOnce<T>(path: string, reqOpts: TransportOptions, exposeCookies: boolean, resolveStatus: ResolveStatus | undefined, sent: { connection: number }, deadline?: RequestDeadline): Promise<CallPoolResponse<T>> {
        const { body: requestBody, headers: requestHeaders, method = "GET", binary = false, signal: _signal, timeout, ...transportOptions } = reqOpts;
        // The type-level Omit doesn't stop plain-JS callers: drop the key for real.
        delete (transportOptions as { throwOnError?: boolean }).throwOnError;
        let body = requestBody;
        const headers = this.mergeHeaders(requestHeaders);

        if (body && typeof body === "object" && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
            body = JSON.stringify(body);
            if (!("content-type" in headers)) headers["content-type"] = "application/json";
        }

        const signal = reqOpts.signal instanceof AbortSignal ? reqOpts.signal : undefined;
        signal?.throwIfAborted();
        const permit = this.rateGate ? await this.rateGate.acquire(signal, deadline) : undefined;
        let observedStatus: number | string | undefined;
        let observedRetryAfter: string | string[] | undefined;
        let succeeded = false;
        try {
            // Abort can arrive after the gate grants permission but before this
            // async continuation resumes. Do not dispatch HTTP in that case.
            signal?.throwIfAborted();
            if (this.closePromise) throw new PoolClosedError();
            deadline?.assertCanWait(0);
            const start = performance.now();
            const origin = this.baseUrl.origin;
            sent.connection = this.connection;
            const response = await this.client.request({
                path,
                // Built only by transports that read it: Undici takes `path` and keeps its own validation.
                get url() {
                    return originUrl(origin, path);
                },
                method,
                headers,
                body: body as string | Buffer | Uint8Array | null | undefined,
                signal,
                timeout,
                options: transportOptions,
            });

            const ttfb = performance.now() - start;
            const statusCode = response.statusCode;
            observedStatus = statusCode;
            observedRetryAfter = response.headers["retry-after"];
            // Without a resolver the real status decides at once: TTFB feedback
            // can change scheduling while this body is still downloading. With
            // one, the feedback waits for its verdict on the read body.
            if (!resolveStatus && statusCode < 400) this.onSuccessHeaders(ttfb);
            const resHeaders = this.sanitizeHeaders(response.headers);
            const responseType = this.getResponseBodyType(this.getHeaderValue(resHeaders["content-type"]));
            // `binary` is the caller's own answer to the question the header is
            // meant to answer: a server that omits Content-Type, or calls a JPEG
            // text, would otherwise cost the response its bytes in a UTF-8 decode.
            const isBinaryResponse = statusCode < 400 && (binary || responseType === "binary");

            // Preserve bytes only for successful binary media. Text, JSON and error
            // bodies keep their established string representation.
            const rawBody = isBinaryResponse ? Buffer.from(await response.body.arrayBuffer()) : await response.body.text();

            const resolved = resolveStatus ? this.resolve(resolveStatus, statusCode, resHeaders, rawBody) : undefined;
            const status = resolved ?? statusCode;
            observedStatus = status;
            const succeededHttp = typeof status === "number" && status < 400;
            if (resolveStatus && succeededHttp) this.onSuccessHeaders(ttfb);

            // Full-download mode samples here; TTFB mode already sampled at headers.
            if (this.adaptiveEnabled && !this.useTTFB && succeededHttp) {
                const measuredDuration = performance.now() - start;
                if (measuredDuration > 0) this.updateThrottleLogic(measuredDuration);
            }

            this.assertSuccess(statusCode, resolved, rawBody, resHeaders);

            // Only bodyless HTTP responses skip decoding. An empty ordinary JSON
            // response is still invalid, and an explicit byte request stays a Buffer.
            const emptyResponse = rawBody.length === 0 && (method === "HEAD" || statusCode === 204 || statusCode === 205 || statusCode === 304);

            // Errors above always carry the sanitized copy; the opt-in only
            // uncovers Set-Cookie in the success envelope the caller asked for.
            const result: CallPoolResponse<T> = {
                status: statusCode,
                // assertSuccess let it through: a resolved status here is a successful number.
                ...(typeof resolved === "number" ? { resolvedStatus: resolved } : {}),
                headers: exposeCookies ? { ...response.headers } : resHeaders,
                body: emptyResponse && !binary ? undefined as T : this.parseBody<T>(statusCode, rawBody, resHeaders, responseType === "json"),
            };
            succeeded = true;
            return result;
        } finally {
            if (permit) this.breaker!.complete(permit, signal?.aborted ? undefined : observedStatus, observedRetryAfter, succeeded && !signal?.aborted);
        }
    }

    private sanitizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
        // Always a fresh copy, so CallPoolError never aliases undici's response
        // object. Set-Cookie is redacted before headers can reach an error
        // serializer (JSON.stringify, pino, winston) and leak session cookies.
        const copy = { ...headers };
        if (copy["set-cookie"] !== undefined) copy["set-cookie"] = "[redacted]";
        return copy;
    }

    /** Feedback of a successful response's headers: the 429 recovery hold, then the TTFB sample. */
    private onSuccessHeaders(ttfb: number): void {
        if (this.rateLimitHold > 0) this.rateLimitHold--;
        if (this.adaptiveEnabled && this.useTTFB && ttfb > 0) this.updateThrottleLogic(ttfb);
    }

    /** The status the policies see; undefined when the resolver kept the real one. */
    private resolve(resolveStatus: ResolveStatus, status: number, headers: ResponseHeaders, body: string | Buffer): number | string | undefined {
        let resolved: unknown;
        try {
            resolved = resolveStatus({ status, headers, body });
        } catch (cause) {
            // Not a transport failure: never retried as one.
            const error = new CallPoolError("[CallPool] 'resolveStatus' threw", { statusCode: status, headers, retryable: false });
            error.cause = cause;
            throw error;
        }
        if (resolved === undefined || resolved === status) return undefined;
        if (isNamedStatus(resolved) || (Number.isInteger(resolved) && (resolved as number) >= 100 && (resolved as number) <= 599)) {
            return resolved as number | string;
        }
        throw new CallPoolError(`[CallPool] 'resolveStatus' returned an invalid status: ${String(resolved)}`, { statusCode: status, headers, retryable: false });
    }

    private assertSuccess(statusCode: number, resolved: number | string | undefined, rawBody: string | Buffer, resHeaders: ResponseHeaders): void {
        const status = resolved ?? statusCode;
        if (typeof status === "number" && status < 400) return;
        // A binary body is decoded only here, for a response resolved into a failure.
        const body = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
        const real = resolved === undefined ? "" : ` (HTTP ${statusCode})`;
        const message = typeof status === "string"
            ? `Resolved as '${status}'${real}: ${body.substring(0, 200)}`
            : status === 429 ? `Rate Limit Hit (429)${real}` : `${status >= 500 ? "Server" : "Client"} Error ${status}${real}: ${body.substring(0, 200)}`;
        throw new CallPoolError(message, {
            statusCode, resolvedStatus: resolved, body, headers: resHeaders,
            retryable: matchesCode(status, this.retryCodes),
            retryAfterMs: parseRetryAfter(resHeaders["retry-after"], this.maxRetryAfter),
        });
    }

    private parseBody<T>(statusCode: number, rawBody: string | Buffer, resHeaders: Record<string, string | string[] | undefined>, isJson: boolean): T {
        // Bytes were asked for, explicitly or by content type: parsing them
        // back into JSON would undo the very thing that was requested.
        if (Buffer.isBuffer(rawBody)) return rawBody as unknown as T;
        if (isJson) {
            try {
                return JSON.parse(rawBody) as T;
            } catch {
                throw new CallPoolError("Invalid JSON response", { statusCode, body: rawBody, headers: resHeaders, retryable: false });
            }
        }

        return rawBody as unknown as T;
    }

    private getResponseBodyType(contentType: string | undefined): "json" | "text" | "binary" {
        if (contentType === undefined) return "text";
        // Share one classification between byte reading and JSON decoding;
        // media type parameters must not influence either decision.
        const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
        if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
        if (
            mediaType.startsWith("text/") ||
            mediaType.endsWith("+xml") ||
            mediaType === "application/xml" ||
            mediaType === "application/javascript" ||
            mediaType === "application/x-javascript" ||
            mediaType === "application/x-www-form-urlencoded" ||
            mediaType === "image/svg+xml"
        ) return "text";
        return "binary";
    }

    private mergeHeaders(requestHeaders?: Record<string, string>): Record<string, string> {
        const headers: Record<string, string> = Object.create(null);
        // Normalize each source separately so request overrides always win,
        // even when defaults contain multiple spellings of the same name.
        for (const [name, value] of Object.entries(this.defaultHeaders)) headers[name.toLowerCase()] = value;
        if (requestHeaders) {
            for (const [name, value] of Object.entries(requestHeaders)) headers[name.toLowerCase()] = value;
        }
        return headers;
    }

    private getHeaderValue(value: string | string[] | undefined) {
        return Array.isArray(value) ? value[0] : value;
    }

    // ==========================================
    // ADAPTIVE LOGIC CORE (Single-threshold + stable baseline)
    // ==========================================

    private updateThrottleLogic(duration: number) {
        // Trivially fast request: the server has headroom -> recover.
        // Excluded from the baseline (even at bootstrap) so cache hits can't
        // poison it: a tiny first sample would flag every real request as
        // congestion, and the baseline could never re-learn.
        if (duration < this.adaptiveIgnoreBelow) {
            this.congestionHits = 0;
            this.increaseConcurrency();
            return;
        }

        // First meaningful sample establishes the baseline
        if (this.avgLatency === 0) {
            this.avgLatency = duration;
            return;
        }

        const congestionThreshold = this.avgLatency * this.congestionRatio;

        // Congestion: require breachLimit consecutive samples before reducing.
        // Congested samples are NOT folded into the baseline (prevents drift).
        if (duration > congestionThreshold) {
            this.congestionHits++;
            if (this.congestionHits >= this.breachLimit) {
                this.congestionHits = 0;
                this.reduceConcurrency();
            }
            return;
        }

        // Neutral zone: healthy sample -> learn the baseline and recover.
        this.congestionHits = 0;
        this.avgLatency = this.emaAlpha * duration + (1 - this.emaAlpha) * this.avgLatency;
        this.increaseConcurrency();
    }

    private increaseConcurrency() {
        // After a 429 the latency baseline says nothing about the server's
        // quota: growth waits for `recoveryAfter` successes.
        if (this.rateLimitHold > 0) return;
        const next = Math.min(this.currentConcurrency + this.increaseStep, this.maxConcurrency);
        this.applyNewSettings(next);
    }

    private reduceConcurrency(factor: number = this.decreaseFactor) {
        // AIMD decrease: multiplicative factor, but always at least -1 connection.
        const raw = Math.min(this.currentConcurrency * factor, this.currentConcurrency - 1);
        const next = Math.max(raw, this.minConcurrency);
        this.applyNewSettings(next);
    }

    /** Adaptive concurrency feedback is separate from the shared pause policy. */
    private onRateLimited(waitMs: number) {
        const signal = this.rateLimitSignal;
        if (!signal) return;
        const now = performance.now();
        const newEpisode = now >= this.rateLimitedUntil;
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, now + (this.breaker?.pausedFor() ?? 0), now + waitMs);
        this.rateLimitHold = signal.recoveryAfter;
        this.congestionHits = 0;
        if (newEpisode) {
            this.reduceConcurrency(signal.decreaseFactor);
            this.flushLimiterUpdate();
        }
    }

    private applyNewSettings(newConcurrency: number) {
        newConcurrency = Math.floor(newConcurrency);
        if (newConcurrency === this.currentConcurrency) return;

        // Logical state updates immediately so the next decision builds on it.
        this.currentConcurrency = newConcurrency;

        // The actual limiter update is debounced (trailing) to avoid thrashing.
        this.scheduleLimiterUpdate();
    }

    private scheduleLimiterUpdate() {
        const elapsed = performance.now() - this.lastSettingsUpdate;

        if (elapsed >= this.tuningDebounce) {
            this.flushLimiterUpdate();
            return;
        }

        if (this.pendingUpdateTimer) return;

        this.pendingUpdateTimer = setTimeout(() => {
            this.pendingUpdateTimer = null;
            this.flushLimiterUpdate();
        }, this.tuningDebounce - elapsed);
    }

    private flushLimiterUpdate() {
        if (this.pendingUpdateTimer) {
            clearTimeout(this.pendingUpdateTimer);
            this.pendingUpdateTimer = null;
        }

        this.lastSettingsUpdate = performance.now();
        this.scheduler.setMaxConcurrent(this.currentConcurrency);
    }

    /**
     * Returns the pool's current concurrency limit. Under adaptive throttling this
     * is the live, dynamically tuned value and can differ from the static
     * `concurrency.limit` passed to the constructor.
     */
    public getCurrentConcurrency(): number {
        return this.currentConcurrency;
    }

    /**
     * Returns a live snapshot of the pool: queued jobs, in-flight jobs and the
     * current concurrency limit.
     */
    public getStats(): CallPoolStats {
        return {
            queued: this.scheduler.queued,
            running: this.scheduler.running,
            concurrency: this.currentConcurrency,
            pausedFor: this.rateGate?.pausedFor() ?? 0,
            circuitBreaker: this.breaker?.getState() ?? "disabled",
            reconnects: this.reconnects,
        };
    }

    /**
     * Shuts the pool down: queued (not yet started) requests are rejected,
     * in-flight requests are awaited, then the underlying sockets are closed.
     * Idempotent and concurrent-safe: every call awaits the same teardown.
     */
    public async close(): Promise<void> {
        this.closePromise ??= this.doClose();
        return this.closePromise;
    }

    private async doClose(): Promise<void> {
        if (this.pendingUpdateTimer) {
            clearTimeout(this.pendingUpdateTimer);
            this.pendingUpdateTimer = null;
        }
        this.rateGate?.stop();
        await this.scheduler.stop();
        await this.client.close();
    }
}

/**
 * `path` on the pool's origin, for transports that take a full URL. The URL is
 * built by concatenation, so "//host", "\\host" or an absolute URL can never
 * name another host; a path that does not start with "/" is rejected, as Undici
 * rejects it. Never retried: every attempt would fail the same way.
 */
function originUrl(origin: string, path: string): URL {
    const url = path.startsWith("/") ? new URL(origin + path) : undefined;
    if (url?.origin === origin) return url;
    throw new CallPoolError(`[CallPool] path must start with "/" and stay on ${origin}: ${path.slice(0, 100)}`, { retryable: false });
}
