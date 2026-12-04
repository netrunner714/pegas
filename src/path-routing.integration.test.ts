import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { generateCaddyfileSnippet } from "./generator.js";
import { PEGAS_GATEWAY_IMAGE } from "./docker.js";

const dockerAvailable = process.platform === "linux" && spawnSync("docker", ["info"], { stdio: "ignore", timeout: 5000 }).status === 0;

/** Нужен именно настоящий Caddy: порядок handle и поведение потоков нельзя проверить строковыми тестами. */
describe.skipIf(!dockerAvailable)("маршруты по пути через Caddy", () => {
  it("сохраняет HTTP, SSE и WebSocket", async () => {
    let streamClosed = false;
    const api = createServer((req, res) => {
      if (req.url?.startsWith("/api/events")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: first\n\n");
        const timer = setInterval(() => res.write(": pulse\n\n"), 100);
        res.on("close", () => { clearInterval(timer); streamClosed = true; });
        return;
      }
      if (req.url === "/api/redirect") {
        res.writeHead(302, { location: "/dashboard", "set-cookie": "session=ok; HttpOnly" });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ url: req.url, method: req.method, cookie: req.headers.cookie, body: Buffer.concat(chunks).toString() }));
      });
    });
    const web = createServer((_req, res) => res.end("web"));
    const listen = (server: typeof api) => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    const [apiPort, webPort] = await Promise.all([listen(api), listen(web)]);
    let websocketClosed = false;
    const wsServer = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req, server) { if (server.upgrade(req)) return; return new Response("upgrade required", { status: 400 }); },
      websocket: { message(ws, msg) { ws.send(`echo:${msg}`); }, close() { websocketClosed = true; } },
    });
    const probe = createTcpServer();
    const gatewayPort = await new Promise<number>((resolve) => probe.listen(0, "127.0.0.1", () => resolve((probe.address() as { port: number }).port)));
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const dir = mkdtempSync(path.join(os.tmpdir(), "pegas-path-routing-"));
    const config = path.join(dir, "Caddyfile");
    writeFileSync(config, generateCaddyfileSnippet({
      domain: `:${gatewayPort}`, upstream: `127.0.0.1:${webPort}`,
      pathRoutes: [
        { path: "/api", match: "prefix", to: "api", upstream: `127.0.0.1:${apiPort}` },
        { path: "/api/ws", match: "exact", to: "ws", upstream: `127.0.0.1:${wsServer.port}` },
        { path: "/strip", match: "prefix", to: "api", upstream: `127.0.0.1:${apiPort}`, stripPrefix: true },
      ],
    }));
    const name = `pegas-path-test-${randomUUID()}`;
    const caddy = spawn("docker", ["run", "--rm", "--name", name, "--network", "host", "-v", `${config}:/etc/caddy/Caddyfile:ro`, PEGAS_GATEWAY_IMAGE, "caddy", "run", "--config", "/etc/caddy/Caddyfile"], { stdio: "ignore" });
    try {
      const base = `http://127.0.0.1:${gatewayPort}`;
      let ready = false;
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch(base)).ok) { ready = true; break; } } catch { /* Caddy запускается */ }
        await Bun.sleep(100);
      }
      expect(ready).toBe(true);
      const response = await fetch(`${base}/api/items?q=1`, { method: "POST", headers: { cookie: "session=one" }, body: "hello" });
      expect(await response.json()).toEqual({ url: "/api/items?q=1", method: "POST", cookie: "session=one", body: "hello" });
      expect(await (await fetch(`${base}/strip/hello?q=2`)).json()).toEqual({ url: "/hello?q=2", method: "GET", body: "" });
      const redirect = await fetch(`${base}/api/redirect`, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("location")).toBe("/dashboard");
      expect(redirect.headers.get("set-cookie")).toContain("session=ok");
      expect(await (await fetch(`${base}/apix`)).text()).toBe("web");
      const socket = connect(gatewayPort, "127.0.0.1");
      socket.write("GET /api/events HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept-Encoding: gzip\r\n\r\n");
      await Promise.race([
        new Promise<void>((resolve, reject) => { let received = ""; socket.on("data", (data) => { received += data.toString(); if (received.includes("data: first")) { socket.destroy(); resolve(); } }); socket.on("error", reject); }),
        Bun.sleep(3000).then(() => { throw new Error("SSE не поступил вовремя"); }),
      ]);
      for (let i = 0; i < 30 && !streamClosed; i++) await Bun.sleep(100);
      expect(streamClosed).toBe(true);
      const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/api/ws`);
      await Promise.race([
        new Promise<void>((resolve, reject) => { ws.onopen = () => ws.send("hello"); ws.onerror = () => reject(new Error("WebSocket error")); ws.onmessage = (event) => { if (event.data !== "echo:hello") reject(new Error("WebSocket mismatch")); else resolve(); }; }),
        Bun.sleep(3000).then(() => { throw new Error("WebSocket timeout"); }),
      ]);
      ws.close();
      for (let i = 0; i < 30 && !websocketClosed; i++) await Bun.sleep(100);
      expect(websocketClosed).toBe(true);
    } finally {
      spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
      caddy.kill();
      wsServer.stop(true);
      api.closeAllConnections(); api.close();
      web.closeAllConnections(); web.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
