import { afterEach, describe, expect, it, vi } from "vitest";
import { CallPool, CallPoolTimeoutError, undiciTransport, type CallPoolOptions, type ReconnectContext, type Transport, type TransportRequest, type TransportResponse } from "../../src/index";

function response(statusCode = 200, body = '{"ok":true}'): TransportResponse {
    return {
        statusCode,
        headers: { "content-type": "application/json" },
        body: { text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer },
    };
}

/** A transport answering `statuses` in order (200 once they run out), recording what the pool hands it. */
function fakeTransport(statuses: Array<number | Error> = [], extra: Partial<Transport> = {}) {
    const requests: TransportRequest[] = [];
    const reconnections = { count: 0 };
    const close = vi.fn(async () => {});
    const transport: Transport = {
        async request(request) {
            requests.push(request);
            const next = statuses.shift() ?? 200;
            if (next instanceof Error) throw next;
            return response(next);
        },
        reconnect: () => {
            reconnections.count += 1;
        },
        close,
        ...extra,
    };
    const factory = vi.fn(() => transport);
    return { factory, requests, reconnections, close };
}

afterEach(() => vi.restoreAllMocks());

describe("transport", () => {
    it("builds the transport with the pool's origin and concurrency", async () => {
        const { factory } = fakeTransport();
        const pool = new CallPool({ baseUrl: "https://example.com/api", concurrency: { limit: 4 }, transport: factory });
        try {
            expect(factory).toHaveBeenCalledWith({ origin: "https://example.com", connections: 4 });
        } finally { await pool.close(); }
    });

    it("hands the transport the request: path, URL on the origin, merged headers, serialized body, timeout and passthrough", async () => {
        const { factory, requests } = fakeTransport();
        const pool = new CallPool({ baseUrl: "https://example.com", defaultHeaders: { "X-Default": "a", Accept: "x" }, transport: factory });
        try {
            await pool.request("/items?page=2", { method: "POST", headers: { accept: "application/json" }, body: { id: 1 }, timeout: 500, reset: true });
            const [request] = requests;
            expect(request).toMatchObject({
                path: "/items?page=2",
                method: "POST",
                headers: { "x-default": "a", accept: "application/json", "content-type": "application/json" },
                body: '{"id":1}',
                timeout: 500,
                options: { reset: true },
            });
            expect(request.url.href).toBe("https://example.com/items?page=2");
        } finally { await pool.close(); }
    });

    it("keeps a //host path on the pool's origin", async () => {
        const { factory, requests } = fakeTransport();
        const pool = new CallPool({ baseUrl: "https://example.com", transport: factory });
        try {
            await pool.request("//other.example/x");
            expect(requests[0].url.host).toBe("example.com");
            expect(requests[0].url.pathname).toBe("//other.example/x");
        } finally { await pool.close(); }
    });

    it("retries on the same connection when retry.reconnect is not set", async () => {
        const { factory, requests, reconnections } = fakeTransport([403, 503]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0 }, transport: factory });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
            expect(requests).toHaveLength(3);
            expect(reconnections.count).toBe(0);
            expect(pool.getStats().reconnects).toBe(0);
        } finally { await pool.close(); }
    });

    it("reconnects only before the retries retry.reconnect selects, and reports each new connection", async () => {
        const { factory, requests, reconnections } = fakeTransport([403, 503]);
        const reported: ReconnectContext[] = [];
        const pool = new CallPool({
            baseUrl: "https://example.com",
            retry: { delay: 0, reconnect: { enabled: true, codes: [403], onReconnect: context => reported.push(context) } },
            transport: factory,
        });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
            expect(requests).toHaveLength(3);
            expect(reconnections.count).toBe(1);
            expect(reported.map(({ attempt, status, reconnects }) => [attempt, status, reconnects])).toEqual([[1, 403, 1]]);
            expect(pool.getStats().reconnects).toBe(1);
        } finally { await pool.close(); }
    });

    it("reconnects on a resolved status, and on transport errors only with networkErrors", async () => {
        const failure = new Error("socket hang up");
        const resolveStatus = () => (requests.length === 1 ? "blocked" : undefined);
        const { factory, requests, reconnections } = fakeTransport([200, failure, failure]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, maxAttempts: 4, codes: ["blocked"], reconnect: { enabled: true, codes: ["blocked"] } }, resolveStatus, transport: factory });
        try {
            await pool.request("/");
            expect(reconnections.count).toBe(1);
        } finally { await pool.close(); }

        const other = fakeTransport([failure, failure]);
        const reconnecting = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, reconnect: { enabled: true, networkErrors: true } }, transport: other.factory });
        try {
            await reconnecting.request("/");
            expect(other.reconnections.count).toBe(2);
        } finally { await reconnecting.close(); }
    });

    it("reconnects once for the failures of one episode: attempts sent on the replaced connection retry on the new one", async () => {
        let connection = 0;
        let arrived = 0;
        let release!: () => void;
        const allInFlight = new Promise<void>(resolve => { release = resolve; });
        const sentOn: number[] = [];
        const { factory, reconnections } = fakeTransport([], {
            async request() {
                const used = connection;
                sentOn.push(used);
                if (used === 0 && ++arrived === 10) release();
                if (used === 0) await allInFlight;
                // The first connection is blocked; the second answers
                return response(used === 0 ? 403 : 200);
            },
            reconnect: () => {
                connection += 1;
                reconnections.count += 1;
            },
        });
        const pool = new CallPool({ baseUrl: "https://example.com", concurrency: { limit: 10 }, retry: { delay: 0, reconnect: { enabled: true, codes: [403] } }, transport: factory });
        try {
            const results = await Promise.all(Array.from({ length: 10 }, () => pool.request("/")));
            expect(results).toHaveLength(10);
            expect(reconnections.count).toBe(1);
            expect(sentOn.filter(used => used === 1)).toHaveLength(10);
            expect(pool.getStats().reconnects).toBe(1);
        } finally { await pool.close(); }
    });

    it("reconnects again when the new connection fails too", async () => {
        const { factory, reconnections } = fakeTransport([403, 403]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, reconnect: { enabled: true, codes: [403] } }, transport: factory });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
            expect(reconnections.count).toBe(2);
        } finally { await pool.close(); }
    });

    it("keeps the retry when onReconnect throws", async () => {
        const { factory } = fakeTransport([403]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, reconnect: { enabled: true, codes: [403], onReconnect: () => { throw new Error("log down"); } } }, transport: factory });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
        } finally { await pool.close(); }
    });

    it("does not wait for a stalled reconnection past the deadline or the caller's abort", async () => {
        const { factory } = fakeTransport([503, 503], { reconnect: () => new Promise<void>(() => {}) });
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, reconnect: { enabled: true, codes: [503] } }, transport: factory });
        const controller = new AbortController();
        const reason = new Error("stop");
        try {
            await expect(pool.request("/", { maxElapsedTime: 30 })).rejects.toBeInstanceOf(CallPoolTimeoutError);
            const aborted = pool.request("/", { signal: controller.signal });
            setTimeout(() => controller.abort(reason), 10);
            await expect(aborted).rejects.toBe(reason);
            expect(pool.getStats().running).toBe(0);
        } finally { await pool.close(); }
    });

    it("refuses retry.reconnect with a transport that cannot reconnect, and a transport still exposing rotate", () => {
        const { factory } = fakeTransport([], { reconnect: undefined });
        expect(() => new CallPool({ baseUrl: "https://example.com", retry: { reconnect: { enabled: true, codes: [403] } }, transport: factory })).toThrow(/needs a transport that can reconnect/);
        const legacy = fakeTransport([], { reconnect: undefined, rotate: () => {} } as Partial<Transport>);
        expect(() => new CallPool({ baseUrl: "https://example.com", transport: legacy.factory })).toThrow(/'Transport.rotate' was replaced/);
    });

    it("stays on the connection while retry.reconnect is not enabled, even with codes", async () => {
        const { factory, reconnections } = fakeTransport([403, 403]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, reconnect: { codes: [403], networkErrors: true } }, transport: factory });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
            expect(reconnections.count).toBe(0);
        } finally { await pool.close(); }
    });

    it("reconnects on 403 and 429 by default once enabled, and not on a 5xx", async () => {
        const { factory, reconnections } = fakeTransport([403, 429, 503]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, maxAttempts: 4, reconnect: { enabled: true } }, transport: factory });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
            expect(reconnections.count).toBe(2);
        } finally { await pool.close(); }
    });

    it("limits the default reconnect codes to those retry.codes retries", async () => {
        const { factory, reconnections } = fakeTransport([403]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, codes: [403, "5xx"], reconnect: { enabled: true } }, transport: factory });
        try {
            await expect(pool.request("/")).resolves.toEqual({ ok: true });
            expect(reconnections.count).toBe(1);
        } finally { await pool.close(); }
    });

    it("refuses reconnect selectors the retry policy never repeats", () => {
        const base = { baseUrl: "https://example.com", transport: fakeTransport().factory };
        expect(() => new CallPool({ ...base, retry: { codes: ["5xx"], reconnect: { enabled: true, codes: [403] } } })).toThrow(/has 403, which 'retry.codes' does not retry/);
        expect(() => new CallPool({ ...base, retry: { codes: [403], reconnect: { enabled: true, codes: ["4xx"] } } })).toThrow(/has "4xx"/);
        expect(() => new CallPool({ ...base, retry: { networkErrors: false, reconnect: { enabled: true, networkErrors: true } } })).toThrow(/requires 'retry.networkErrors'/);
        expect(() => new CallPool({ ...base, retry: { reconnect: { enabled: "yes" as unknown as boolean } } })).toThrow(/'retry.reconnect.enabled' must be a boolean/);
        expect(() => new CallPool({ ...base, retry: { codes: ["4xx"], reconnect: { enabled: true, codes: [403] } } })).not.toThrow();
    });

    it("settles the caller at its abort, and keeps the slot and close() until the transport's request settles", async () => {
        let release!: () => void;
        const settled = new Promise<void>(resolve => { release = resolve; });
        // A client that cannot stop a request before its headers (impit): it settles only when the exchange ends
        const { factory } = fakeTransport([], { request: () => settled.then(() => { throw new Error("aborted late"); }) });
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { maxAttempts: 1 }, transport: factory });
        await expect(pool.request("/", { maxElapsedTime: 20 })).rejects.toBeInstanceOf(CallPoolTimeoutError);
        expect(pool.getStats().running).toBe(1);
        let closed = false;
        const closing = pool.close().then(() => { closed = true; });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(closed).toBe(false);
        release();
        await closing;
        expect(pool.getStats().running).toBe(0);
    });

    it("does not reconnect when the failure is not retried", async () => {
        const { factory, reconnections } = fakeTransport([404]);
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0, reconnect: { enabled: true, codes: [403] } }, transport: factory });
        try {
            await expect(pool.request("/")).rejects.toMatchObject({ statusCode: 404 });
            expect(reconnections.count).toBe(0);
        } finally { await pool.close(); }
    });

    it("never retries an error the transport calls fatal", async () => {
        const fatal = new Error("bad request shape");
        const { factory, requests } = fakeTransport([fatal, fatal], { isFatal: error => error === fatal });
        const pool = new CallPool({ baseUrl: "https://example.com", retry: { delay: 0 }, transport: factory });
        try {
            await expect(pool.request("/")).rejects.toBe(fatal);
            expect(requests).toHaveLength(1);
        } finally { await pool.close(); }
    });

    it("closes the transport once the pool has drained", async () => {
        const { factory, close } = fakeTransport();
        const pool = new CallPool({ baseUrl: "https://example.com", transport: factory });
        await pool.request("/");
        await pool.close();
        expect(close).toHaveBeenCalledOnce();
    });

    it("validates transport, network and timeout", async () => {
        const { factory } = fakeTransport();
        expect(() => new CallPool({ baseUrl: "https://example.com", transport: {} } as unknown as CallPoolOptions)).toThrow("'transport' must be a transport factory");
        expect(() => new CallPool({ baseUrl: "https://example.com", transport: factory, network: { connections: 2 } })).toThrow("'network' cannot be combined with 'transport'");
        const pool = new CallPool({ baseUrl: "https://example.com", transport: factory });
        try {
            for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
                await expect(pool.request("/", { timeout })).rejects.toThrow("'timeout' must be a positive finite number");
            }
        } finally { await pool.close(); }
    });

    it("keeps network as the deprecated spelling of undiciTransport({ network })", async () => {
        const direct = new CallPool({ baseUrl: "http://localhost", network: { connections: 2 } });
        const explicit = new CallPool({ baseUrl: "http://localhost", transport: undiciTransport({ network: { connections: 2 } }) });
        await Promise.all([direct.close(), explicit.close()]);
    });
});
