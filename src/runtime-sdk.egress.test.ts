import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import http from "node:http";

const baseCtx = { project: "x", projectId: "x-1", scenario: "production", service: "web", services: { web: { driver: "docker", scheme: "http", port: 3000 } } };

function setEgress(value) {
  process.env.PEGAS_CONTEXT = JSON.stringify({ ...baseCtx, env: value === undefined ? {} : { EGRESS_PROXY_URL: value } });
}

describe("egressFetch / egressProxyUrl (issue #38)", () => {
  beforeEach(async () => { const { _resetForTests } = await import("./runtime-sdk.js"); _resetForTests(); });
  afterEach(async () => { const { _resetForTests } = await import("./runtime-sdk.js"); _resetForTests(); delete process.env.PEGAS_CONTEXT; });

  it("direct/none/off и отсутствие значения — без прокси", async () => {
    const { egressProxyUrl, _resetForTests } = await import("./runtime-sdk.js");
    for (const v of [undefined, "direct", "DIRECT", " none ", "off"]) { setEgress(v); _resetForTests(); expect(egressProxyUrl()).toBeUndefined(); }
  });

  it("валидный http URL возвращается как адрес прокси", async () => {
    const { egressProxyUrl } = await import("./runtime-sdk.js");
    setEgress("http://proxy.internal:10809");
    expect(egressProxyUrl()).toBe("http://proxy.internal:10809");
  });

  it("невалидное значение — ошибка без реквизитов в тексте", async () => {
    const { egressProxyUrl, PegasRuntimeError } = await import("./runtime-sdk.js");
    setEgress("://user:secretpass@bad");
    try { egressProxyUrl(); throw new Error("should throw"); } catch (e) { expect(e).toBeInstanceOf(PegasRuntimeError); expect(String(e.message)).not.toContain("secretpass"); }
    setEgress("socks5://proxy.internal:1080");
    const { _resetForTests } = await import("./runtime-sdk.js"); _resetForTests();
    expect(() => egressProxyUrl()).toThrow(PegasRuntimeError);
  });

  it("direct-режим: обычный запрос проходит", async () => {
    const server = http.createServer((req, res) => { res.writeHead(200); res.end("ok"); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      setEgress("direct");
      const { egressFetch, _resetForTests } = await import("./runtime-sdk.js"); _resetForTests();
      const res = await egressFetch("http://127.0.0.1:" + server.address().port + "/");
      expect(res.status).toBe(200); expect(await res.text()).toBe("ok");
    } finally { server.close(); }
  });

  it("proxy-режим на Bun — fail closed, без тихого direct", async () => {
    setEgress("http://127.0.0.1:9");
    const { egressFetch, PegasRuntimeError } = await import("./runtime-sdk.js");
    await expect(egressFetch("http://127.0.0.1:1/")).rejects.toBeInstanceOf(PegasRuntimeError);
  });
});
