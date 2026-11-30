import type { Pool, ProxyAgent } from "undici";
import { CallPool, fetchTransport, undiciTransport, type CallPoolOptions, type NetworkOptions, type RequestOptions, type TransportFactory } from "../../src/index.js";
import { impitTransport } from "../../src/transports/impit.js";

declare const direct: Pool.Options;
declare const proxy: ProxyAgent.Options;
const directOptions: NetworkOptions = direct;
const proxyOptions: NetworkOptions = proxy;
new CallPool({ baseUrl: "https://example.com", network: directOptions });
new CallPool({ baseUrl: "https://example.com", network: proxyOptions });
new CallPool({
    baseUrl: "https://example.com",
    maxElapsedTime: 5000,
    defaultHeaders: { "x-target": "value" },
    circuitBreaker: { enabled: true, codes: [403, 429, 503], failureThreshold: 3, halfOpen: { after: 10000, maxRetryAfter: 60000, maxConcurrent: 1, successThreshold: 2 } },
    rateLimit: { enabled: false },
    retry: { codes: [408, 429, "5xx"] as const, maxDelay: 10000, networkErrors: false },
    network: { uri: "http://proxy.example.com", pipelining: 0, headersTimeout: 1000, requestTls: { ca: "pem" }, proxyTls: { servername: "proxy.example.com" } },
});
const overrides: RequestOptions = { maxElapsedTime: 1000, reset: true, headersTimeout: 0, bodyTimeout: 500 };
declare const pool: CallPool;
pool.request("/", overrides);
// @ts-expect-error Old network alias was removed.
const oldProxy: CallPoolOptions = { baseUrl: "http://example.com", network: { proxy: "http://proxy.example.com" } };
// @ts-expect-error Default target headers are no longer transport options.
const oldHeaders: CallPoolOptions = { baseUrl: "http://example.com", network: { defaultHeaders: {} } };
// @ts-expect-error Total budget belongs at root/request level.
const oldDeadline: CallPoolOptions = { baseUrl: "http://example.com", retry: { maxElapsedTime: 1000 } };
// @ts-expect-error Shared failure protection belongs to circuitBreaker.
const oldPause: CallPoolOptions = { baseUrl: "http://example.com", adaptive: { rateLimitSignal: { pause: true } } };
// @ts-expect-error Only 4xx/5xx family selectors are supported.
const badCodes: CallPoolOptions = { baseUrl: "http://example.com", retry: { codes: ["3xx"] } };

new CallPool({
    baseUrl: "https://example.com",
    resolveStatus: ({ status, body }) => (body === "ERRX-2" ? "blocked" : status === 404 ? 200 : undefined),
    retry: { codes: [429, "5xx", "blocked"] },
    circuitBreaker: { enabled: true, codes: [429, "blocked"] },
});
pool.request("/", { resolveStatus: () => 401 });
// @ts-expect-error A named status starts with a lowercase letter.
const upperName: CallPoolOptions = { baseUrl: "http://example.com", retry: { codes: ["Blocked"] } };
// @ts-expect-error A resolver answers a number, a named status or undefined.
const booleanResolver: CallPoolOptions = { baseUrl: "http://example.com", resolveStatus: () => true };

// @ts-expect-error The draft pauseCodes option was replaced by circuitBreaker.
const oldPauseCodes: CallPoolOptions = { baseUrl: "http://example.com", retry: { pauseCodes: [429] } };
// @ts-expect-error Circuit breakers always wait; no onOpen switch.
const unsupportedOnOpen: CallPoolOptions = { baseUrl: "http://example.com", circuitBreaker: { onOpen: "reject" } };
new CallPool({ baseUrl: "https://example.com", transport: undiciTransport({ network: proxyOptions }) });
new CallPool({ baseUrl: "https://example.com", transport: fetchTransport(fetch) });
new CallPool({ baseUrl: "https://example.com", retry: { reconnect: { enabled: true, codes: [403, "blocked"], networkErrors: true, onReconnect: ({ attempt, status, reconnects }) => void [attempt, status, reconnects] } }, transport: fetchTransport({ create: async () => fetch }) });
// @ts-expect-error rotateOn was replaced by retry.reconnect
fetchTransport({ create: async () => fetch }, { rotateOn: () => true });
new CallPool({ baseUrl: "https://example.com", transport: impitTransport({ browser: "chrome", proxyUrl: async () => "http://proxy.example.com:3128" }) });
const ownTransport: TransportFactory = () => ({
    request: async () => ({ statusCode: 200, headers: {}, body: { text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) } }),
    close: async () => {},
});
new CallPool({ baseUrl: "https://example.com", transport: ownTransport });
pool.request("/", { timeout: 1000 });
