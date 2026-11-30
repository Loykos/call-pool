import { Pool, ProxyAgent, errors } from "undici";
import type { NetworkOptions } from "../types.js";
import { validateNetwork } from "../validation.js";
import type { TransportFactory } from "./transport.js";

export interface UndiciTransportOptions {
    /** Native Undici Pool.Options or ProxyAgent.Options (`uri` selects ProxyAgent), overriding pool defaults. */
    network?: NetworkOptions;
}

/**
 * The default transport: an Undici `Pool` bound to the origin, or a `ProxyAgent`
 * when `network.uri` is set. `timeout` becomes `headersTimeout` and
 * `bodyTimeout` unless the request sets them itself. `reconnect()` opens a new
 * Pool (or ProxyAgent) and closes the old one once its requests are done.
 */
export function undiciTransport({ network }: UndiciTransportOptions = {}): TransportFactory {
    validateNetwork(network);
    return ({ origin, connections }) => {
        const defaults = { connections, pipelining: 1, keepAliveTimeout: 10_000, headersTimeout: 30_000, bodyTimeout: 30_000 };
        const proxied = network !== undefined && "uri" in network && network.uri !== undefined;
        const open = () => (proxied ? new ProxyAgent({ ...defaults, ...network }) : new Pool(origin, { ...defaults, ...network }));
        let client = open();
        /** Replaced clients, closing gracefully: `close()` waits for them too. */
        const closing = new Set<Promise<void>>();

        return {
            request: ({ path, method, headers, body, signal, timeout, options }) =>
                client.request({
                    ...(timeout === undefined ? {} : { headersTimeout: timeout, bodyTimeout: timeout }),
                    ...options,
                    // A Pool is bound to its origin; a ProxyAgent is origin-agnostic
                    // and must be told the tunnel target on every request.
                    ...(proxied ? { origin } : {}),
                    path,
                    method,
                    headers,
                    body: body ?? null,
                    signal,
                }),
            isFatal: error =>
                error instanceof errors.InvalidArgumentError ||
                error instanceof errors.InvalidReturnValueError ||
                error instanceof errors.RequestAbortedError,
            reconnect: () => {
                const replaced = client.close().catch(() => undefined);
                closing.add(replaced);
                void replaced.finally(() => closing.delete(replaced));
                client = open();
            },
            close: async () => {
                await Promise.all([client.close(), ...closing]);
            },
        };
    };
}
