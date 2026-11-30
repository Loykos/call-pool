import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CallPool, undiciTransport, type TransportFactory } from "../../src/index";
import { impitTransport } from "../../src/transports/impit";

/** A server that refuses every request arriving on its first connection, as a site that blocked one IP. */
function startServer(): Promise<{ server: Server; baseUrl: string; sockets: () => number }> {
    let first: Socket | undefined;
    const seen = new Set<Socket>();
    const server = createServer((req, res) => {
        first ??= req.socket;
        seen.add(req.socket);
        res.statusCode = req.socket === first ? 403 : 200;
        res.setHeader("content-type", "text/plain");
        res.end(String(res.statusCode));
    });
    return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
        resolve({ server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sockets: () => seen.size });
    }));
}

const TRANSPORTS: Array<[string, () => TransportFactory]> = [
    ["undiciTransport", () => undiciTransport()],
    ["impitTransport", () => impitTransport({ browser: "chrome" })],
];

describe.each(TRANSPORTS)("retry.reconnect over real connections: %s", (_name, transport) => {
    let server: Server | undefined;
    let pool: CallPool | undefined;

    afterEach(async () => {
        await pool?.close();
        server?.closeAllConnections();
        await new Promise(resolve => server?.close(resolve));
    });

    it("retries on the same connection without reconnect", async () => {
        const started = await startServer();
        server = started.server;
        pool = new CallPool({ baseUrl: started.baseUrl, retry: { delay: 0, maxAttempts: 3 }, transport: transport() });
        await expect(pool.request("/")).rejects.toMatchObject({ statusCode: 403 });
        expect(started.sockets()).toBe(1);
    });

    it("retries on a new connection when the status is in reconnect.codes", async () => {
        const started = await startServer();
        server = started.server;
        pool = new CallPool({ baseUrl: started.baseUrl, retry: { delay: 0, maxAttempts: 3, reconnect: { enabled: true, codes: [403] } }, transport: transport() });
        await expect(pool.request("/")).resolves.toBe("200");
        expect(started.sockets()).toBe(2);
        expect(pool.getStats().reconnects).toBe(1);
    });
});
