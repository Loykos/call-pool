import { Impit, type HttpMethod, type ImpitOptions, type ImpitResponse, type RequestInit } from "impit";
import { fetchTransport, type FetchLike, type FetchResponseLike, type FetchTransportOptions } from "./fetch.js";
import type { TransportFactory } from "./transport.js";

/**
 * impit errors a retry cannot fix: a malformed request, a refused proxy login,
 * misuse of a body. Timeouts, network, remote protocol and proxy tunnel errors
 * are retried, on a new client when `retry.reconnect` selects them.
 */
const FATAL_ERRORS = new Set([
    "InvalidURL",
    "UnsupportedProtocol",
    "LocalProtocolError",
    "ProxyAuthRequired",
    "CookieConflict",
    "StreamError",
    "StreamConsumed",
    "ResponseNotRead",
    "RequestNotRead",
    "StreamClosed",
]);

/**
 * Default native budget for the request and its body read.
 * `RequestOptions.timeout` overrides it per attempt.
 */
const DEFAULT_TIMEOUT_MS = 30_000;

export interface ImpitTransportOptions extends Omit<ImpitOptions, "proxyUrl"> {
    /**
     * Fixed proxy, or a function called for the first client and again at every
     * reconnection (a new proxy session, so a new IP). Undefined: direct. With a
     * fixed proxy or none, a reconnection opens a new connection on the same IP.
     */
    proxyUrl?: string | (() => string | undefined | Promise<string | undefined>);
    /** Extra init fields for every request (e.g. `forceHttp3`). */
    init?: FetchTransportOptions["init"];
}

/** Whether `error` is an impit error a retry cannot fix. */
export function isImpitFatal(error: unknown): boolean {
    return error instanceof Error && FATAL_ERRORS.has(error.name);
}

/**
 * Sends requests with impit, which impersonates a browser's TLS and HTTP/2
 * fingerprint (`browser: "chrome"`, `"firefox"`, …). Redirects reach
 * the pool as responses, like with the Undici transport.
 */
export function impitTransport(options: ImpitTransportOptions = {}): TransportFactory {
    if ("rotateOn" in options) throw new Error("[CallPool] 'rotateOn' was replaced by 'retry.reconnect' in 0.11 (see migration notes)");
    const { proxyUrl, init, timeout = DEFAULT_TIMEOUT_MS, ...impit } = options;
    return fetchTransport(
        {
            async create(): Promise<FetchLike> {
                const client = new Impit({ ...impit, timeout, proxyUrl: typeof proxyUrl === "function" ? await proxyUrl() : proxyUrl });
                // impit types the method and the body with its own unions, and takes no null body
                return (url, { method, body, signal, ...rest }) => exchange(client, url, { ...(rest as RequestInit), method: method as HttpMethod, body: (body ?? undefined) as RequestInit["body"] }, signal);
            },
        },
        { init, isFatal: isImpitFatal },
    );
}

/**
 * Keep the native exchange observable through the whole body: impit's abort
 * can reject its reads while I/O continues. The pool already settles the caller
 * at cancellation; the body read keeps the slot until EOF or a native read error.
 */
async function exchange(client: Impit, url: string, init: RequestInit, signal: AbortSignal): Promise<FetchResponseLike> {
    signal.throwIfAborted();
    let response: ImpitResponse;
    try {
        response = await client.fetch(url, init);
    } catch (error) {
        signal.throwIfAborted();
        throw error;
    }
    const read = <T>(result: Promise<T>): Promise<T> => result.finally(() => signal.throwIfAborted());
    // A cancellation before headers must also drain the body before rejecting.
    if (signal.aborted) await read(response.arrayBuffer());
    return {
        status: response.status,
        headers: response.headers,
        text: () => read(response.text()),
        arrayBuffer: () => read(response.arrayBuffer()),
    };
}
