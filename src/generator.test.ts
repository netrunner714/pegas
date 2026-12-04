import { describe, it, expect } from "bun:test";
import { buildCorsOriginRegex, generateCaddyfileSnippet } from "./generator.js";

describe("Caddyfile snippet generator", () => {
  it("generates standard proxy config with www redirect and security headers", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "example.com",
      upstream: "web:3000",
    });

    expect(snippet).toContain("www.example.com {");
    expect(snippet).toContain("redir https://example.com{uri} permanent");
    expect(snippet).toContain("example.com {");
    expect(snippet).toContain("reverse_proxy web:3000");
    expect(snippet).toContain("encode gzip zstd");
    expect(snippet).toContain("Strict-Transport-Security");
  });

  it("omits www redirect for subdomains", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.example.com",
      upstream: "api:8000",
    });

    expect(snippet).not.toContain("www.api.example.com {");
    expect(snippet).toContain("api.example.com {");
    expect(snippet).toContain("reverse_proxy api:8000");
  });

  it("omits www redirect for localhost and local domains", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "netrunner714.localhost",
      upstream: "site:3000",
    });

    expect(snippet).not.toContain("www.netrunner714.localhost");
    expect(snippet).toContain("netrunner714.localhost {");
  });

  it("generates SPA + API config", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "app.example.com",
      spa: true,
      upstream: "frontend:80",
      apiUpstream: "backend:4000",
      apiPrefix: "/api/*",
    });

    expect(snippet).toContain("handle /api/* {");
    expect(snippet).toContain("reverse_proxy backend:4000");
    expect(snippet).toContain("handle {");
    expect(snippet).toContain("reverse_proxy frontend:80");
  });

  it("respects --no-www option", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "example.com",
      upstream: "web:3000",
      noWww: true,
    });

    expect(snippet).not.toContain("www.example.com {");
  });

  it("generates multi-path route handlers when routes are specified", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "hub.example.com",
      upstream: "frontend:80",
      routes: {
        "/api/*": "backend:3000",
        "/socket.io/*": { to: "ws:4000", websocket: true },
      },
    });

    expect(snippet).toContain("hub.example.com {");
    expect(snippet).toContain("handle /api/* {");
    expect(snippet).toContain("reverse_proxy backend:3000");
    expect(snippet).toContain("handle /socket.io/* {");
    expect(snippet).toContain("reverse_proxy ws:4000");
    expect(snippet).toContain("handle {");
    expect(snippet).toContain("reverse_proxy frontend:80");
  });

  it("generates automatic CORS preflight and origin validation handlers", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.example.com",
      upstream: "api:3001",
      cors: true,
      corsOrigins: ["example.com", "vibedb.example.com"],
    });

    expect(snippet).toContain("api.example.com {");
    expect(snippet).toContain("@cors_origin header_regexp Origin");
    expect(snippet).toContain("example\\.com|vibedb\\.example\\.com");
    expect(snippet).toContain("@cors_preflight {");
    expect(snippet).toContain("method OPTIONS");
    expect(snippet).toContain("handle @cors_preflight {");
    expect(snippet).toContain('header Access-Control-Allow-Origin "{header.Origin}"');
    expect(snippet).toContain('header Access-Control-Allow-Methods');
    expect(snippet).toContain('header Access-Control-Allow-Credentials "true"');
    expect(snippet).toContain('respond "" 204');
    expect(snippet).toContain('header Vary "Origin"');
    expect(snippet).toContain("handle {");
    expect(snippet).toContain('header @cors_origin Access-Control-Allow-Origin "{header.Origin}"');
    expect(snippet).toContain('header @cors_origin Vary "Origin"');
    expect(snippet).toContain("reverse_proxy api:3001 {");
    expect(snippet).toContain("header_down -Access-Control-Allow-Origin");
    expect(snippet).toContain("header_down -Access-Control-Allow-Credentials");
  });

  it("issue #12: production CORS не доверяет localhost по умолчанию", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.example.com",
      upstream: "api:3001",
      cors: true,
      corsOrigins: ["example.com"],
    });
    expect(snippet).not.toContain("localhost");
    expect(snippet).not.toContain("127\\.0\\.0\\.1");
  });

  it("issue #12: development CORS разрешает localhost с портом", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.localhost",
      upstream: "api:3001",
      cors: true,
      corsOrigins: ["api.localhost"],
      allowLocalhost: true,
    });
    expect(snippet).toContain("localhost(:\\d+)?");
    expect(snippet).toContain("127\\.0\\.0\\.1(:\\d+)?");
  });

  it("issue #12: credentials выключаются явной policy", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.example.com",
      upstream: "api:3001",
      cors: { origins: ["https://app.example.com"], credentials: false },
      corsOrigins: ["example.com"],
    });
    expect(snippet).toContain("@cors_origin");
    // header_down-* всегда удаляет заголовок upstream; ищем именно установку.
    expect(snippet).not.toContain("header Access-Control-Allow-Credentials");
    expect(snippet).not.toContain("header @cors_origin Access-Control-Allow-Credentials");
  });

  it("issue #12: credentials включаются явной policy", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.example.com",
      upstream: "api:3001",
      cors: { origins: ["https://app.example.com"], credentials: true },
      corsOrigins: ["example.com"],
    });
    expect(snippet).toContain('Access-Control-Allow-Credentials "true"');
  });

  it("issue #11: метасимволы regex в custom origins экранируются", () => {
    const regex = buildCorsOriginRegex(["example.com"], ["evil(.*).com"]);
    expect(regex).toContain("evil\\(\\.\\*\\)\\.com");
    expect(regex).not.toContain("(.*)");
  });
});
describe("маршруты по путям", () => {
  it("упорядочивает правила по длине и отдаёт exact перед prefix", () => {
    const snippet = generateCaddyfileSnippet({ domain: "app.example.com", upstream: "web:3000", pathRoutes: [
      { path: "/api", match: "prefix", to: "api", upstream: "api:4000" },
      { path: "/api", match: "exact", to: "web", upstream: "web:3000" },
      { path: "/api/admin", match: "prefix", to: "admin", upstream: "admin:5000", stripPrefix: true },
    ] });
    expect(snippet.indexOf("path /api/admin /api/admin/*")).toBeLessThan(snippet.indexOf("path /api\n"));
    expect(snippet.indexOf("path /api\n")).toBeLessThan(snippet.indexOf("path /api /api/*"));
    expect(snippet).toContain("uri strip_prefix /api/admin");
    expect(snippet).toContain("reverse_proxy web:3000");
  });
});
