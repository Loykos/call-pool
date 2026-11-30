import type { Dispatcher } from "undici";

/** One HTTP attempt, as the pool hands it to the transport. */
export interface TransportRequest {
    /** The path as given to `request()`, for clients bound to the origin (Undici's Pool). */
    path: string;
    /** `path` resolved against the origin of `baseUrl`, for clients that take a full URL. */
    url: URL;
    method: Dispatcher.HttpMethod;
    /** Pool `defaultHeaders` merged with the request's, lowercase names (request wins). */
    headers: Record<string, string>;
    /** Already serialized: object bodies become JSON before reaching the transport. */
    body?: string | Buffer | Uint8Array | null;
    /** Caller signal joined with `maxElapsedTime`: aborts the exchange and the body download. */
    signal?: AbortSignal;
    /** `RequestOptions.timeout`: budget of this attempt in ms; undefined keeps the transport's default. */
    timeout?: number;
    /** The rest of RequestOptions (Undici Dispatcher passthrough): a transport reads only what it knows. */
    options: Record<string, unknown>;
}

/**
 * Resolves once status and headers are in: the pool samples TTFB here, the
 * body is read on demand, once. Same shape as Undici's `Dispatcher.ResponseData`.
 */
export interface TransportResponse {
    statusCode: number;
    /** Lowercase names; repeated headers (set-cookie) as arrays. */
    headers: Record<string, string | string[] | undefined>;
    body: {
        text(): Promise<string>;
        arrayBuffer(): Promise<ArrayBuffer>;
    };
}

/** How requests reach the host: the pool decides when and how many, the transport how. */
export interface Transport {
    /**
     * Settles once the exchange has ended, an aborted one too: the pool settles
     * the caller at the abort, and keeps the slot and `close()` until then.
     */
    request(request: TransportRequest): Promise<TransportResponse>;
    /**
     * Replaces the client with a new one, before the retries `retry.reconnect`
     * selects: the pool calls it once per failure episode. Requests sent after
     * the call use the new client even while it is still being built; the
     * requests in flight finish on the old one. Without it `retry.reconnect`
     * cannot be set.
     */
    reconnect?(): void | Promise<void>;
    /** Transport errors a retry cannot fix (invalid arguments, closed client). Default: none. */
    isFatal?(error: unknown): boolean;
    /** Releases sockets and clients once the pool has drained. */
    close(): Promise<void>;
}

/** What the pool tells a transport when it builds it. */
export interface TransportContext {
    /** Origin of `baseUrl`. */
    origin: string;
    /** `concurrency.limit`: the connections a pooled client needs to serve every slot. */
    connections: number;
}

/** Builds the pool's transport; the pool owns its lifecycle and closes it in `close()`. */
export type TransportFactory = (context: TransportContext) => Transport;
