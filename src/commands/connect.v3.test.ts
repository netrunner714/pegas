import { describe, it, expect, beforeEach } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handleConnect } from "./connect.js";
import { generateCaddyfileSnippet } from "../generator.js";

// Герметичность: docker и reload мокаем — реальные Caddy-контейнеры в юнит-тестах недопустимы.
let routeFiles: Record<string, string> = {};

const contract = {
  projectName: "smoke-app",
  scenarios: ["development"],
  gateway: { development: { httpPort: 80, httpsPort: 443 } },
  services: {
    web: {
      runtime: { development: { driver: "bun" } },
      port: { development: 3000 },
      domains: { development: ["web.smoke-app.localhost"] },
    },
    api: {
      runtime: { development: { driver: "bun" } },
      port: { development: 4000 },
      domains: { development: ["api.smoke-app.localhost"] },
      cors: { development: true },
    },
    redis: {
      runtime: { development: { driver: "docker" } },
      image: { development: "redis:7" },
      port: { development: 6379 },
      ports: { development: ["6379:6379"] },
    },
  },
};

async function tmpProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-connect-"));
  routeFiles = {};
  await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
  return dir;
}

describe("pegas connect v3", () => {
  it("маршруты создаются для host-сервисов с dev-доменами; docker-сервис без доменов не маршрутизируется", async () => {
    const dir = await tmpProject();
    // Герметичность: gatewayDir всегда во временном каталоге теста — иначе роут утекает в ~/.pegas.
    const gwDir = path.join(dir, "gateway");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });

    const routePath = path.join(gwDir, "conf.d", "smoke-app-development.caddy");
    expect(await fs.access(routePath).then(() => true, () => false)).toBe(true);
    const content = await fs.readFile(routePath, "utf-8");
    expect(content).toContain("web.smoke-app.localhost");
    expect(content).toContain("api.smoke-app.localhost");
    expect(content).toContain("host.docker.internal:3000");
    expect(content).toContain("host.docker.internal:4000");
    expect(content).not.toContain("6379");
  });


  it("issue #14: параллельные connect разных проектов не теряют маршруты", async () => {
    const gwDir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-connect-conc-gw-"));
    const makeProject = async (name: string) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `pegas-connect-${name}-`));
      const clone = JSON.parse(JSON.stringify(contract));
      clone.projectName = name;
      for (const svc of Object.values(clone.services) as any[]) {
        if (svc.domains?.development) {
          svc.domains.development = svc.domains.development.map((domain: string) => domain.replace("smoke-app", name));
        }
      }
      await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(clone));
      return dir;
    };
    const dirA = await makeProject("parallel-a");
    const dirB = await makeProject("parallel-b");
    await Promise.all([
      handleConnect({ cwd: dirA, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true }),
      handleConnect({ cwd: dirB, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true }),
    ]);
    const confDir = path.join(gwDir, "conf.d");
    const files = await fs.readdir(confDir);
    expect(files).toContain("parallel-a-development.caddy");
    expect(files).toContain("parallel-b-development.caddy");
    expect(await fs.readFile(path.join(confDir, "parallel-a-development.caddy"), "utf-8")).toContain("web.parallel-a.localhost");
    expect(await fs.readFile(path.join(confDir, "parallel-b-development.caddy"), "utf-8")).toContain("web.parallel-b.localhost");
  });

  it("domains без port — контракт отклоняется валидатором ДО генерации (никакого дефолта 3000)", async () => {
    const dir = await tmpProject();
    const broken = JSON.parse(JSON.stringify(contract));
    delete broken.services.web.port;
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(broken));

    const out: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => out.push(args.join(" "));
    try {
      await handleConnect({ cwd: dir, skipGatewayEnsure: true, skipReload: true, noExit: true, json: true });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    expect(out.join("\n")).toContain("Домены требуют port");
  });

  it("docker-сервис с dev-доменами маршрутизируется на scoped-алиас, а не на host", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-connect-driver-"));
    const mixed = JSON.parse(JSON.stringify(contract)) as any;
    // redis становится docker-сервисом С доменами — раньше connect направил бы его на host.
    mixed.services.redis.domains = { development: ["redis.smoke-app.localhost"] };
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(mixed));
    const gwDir = path.join(dir, "gateway");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });

    const routePath = path.join(gwDir, "conf.d", "smoke-app-development.caddy");
    const content = await fs.readFile(routePath, "utf-8");
    expect(content).toContain("web.smoke-app.localhost");
    expect(content).toContain("host.docker.internal:3000");
    expect(content).toContain("redis.smoke-app.localhost");
    expect(content).toContain("-development-redis:6379");
    expect(content).not.toContain("host.docker.internal:6379");
  });

  it("connect без bun-сервисов всё равно регистрирует docker-домены", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-connect-nobun-"));
    const dockerOnly = {
      ...JSON.parse(JSON.stringify(contract)),
      services: {
        web: {
          runtime: { development: { driver: "docker" } },
          image: { development: "node:24" },
          port: { development: 3000 },
          domains: { development: ["web.smoke-app.localhost"] },
        },
      } as any,
    };
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(dockerOnly));
    const gwDir = path.join(dir, "gateway");

    const out: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => out.push(args.join(" "));
    try {
      await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    const routePath = path.join(gwDir, "conf.d", "smoke-app-development.caddy");
    expect(await fs.access(routePath).then(() => true, () => false)).toBe(true);
    const content = await fs.readFile(routePath, "utf-8");
    expect(content).toContain("web.smoke-app.localhost");
    expect(out.join("\n")).not.toContain("регистрировать нечего");
  });

  it("json-режим: urls для каждого dev-домена", async () => {
    const dir = await tmpProject();
    const gwDir = path.join(dir, "gateway2");
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true, json: true });
    } finally {
      console.log = orig;
    }
    const out = JSON.parse(logs.join("\n"));
    expect(out.status).toBe("connected");
    expect(out.urls.map((u: any) => u.url).sort()).toEqual([
      "https://api.smoke-app.localhost",
      "https://web.smoke-app.localhost",
    ]);
  });
});

describe("generateCaddyfileSnippet: v3-вызов без routes", () => {
  it("сниппет содержит upstream и cors-заголовки", () => {
    const snippet = generateCaddyfileSnippet({
      domain: "api.smoke-app.localhost",
      upstream: "host.docker.internal:4000",
      cors: true,
      corsOrigins: ["web.smoke-app.localhost"],
    });
    expect(snippet).toContain("api.smoke-app.localhost");
    expect(snippet).toContain("host.docker.internal:4000");
    expect(snippet).toContain("header_down -Access-Control-Allow-Origin");
  });
});

describe("connect: host-контекст для Runtime SDK (.pegas/context.json)", () => {
  it("connect пишет context.json: первый host-сервис + все сервисы сценария", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-ctx-"));
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
    const gwDir = path.join(dir, "gw");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });
    const ctxPath = path.join(dir, ".pegas", "context.json");
    const ctx = JSON.parse(await fs.readFile(ctxPath, "utf-8"));
    expect(ctx.service).toBe("web"); // первый host-сервис (driver: bun)
    expect(ctx.scenario).toBe("development");
    expect(Object.keys(ctx.services).sort()).toEqual(["api", "redis", "web"]);
    expect(ctx.services.redis.internalUrl).toBeString();
    expect(ctx.services.web.port).toBe(3000);
  });


  it("issue #15: каждый host-сервис получает собственный context.<service>.json", async () => {
    const dir = await tmpProject();
    const gwDir = path.join(dir, "gw");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });
    const web = JSON.parse(await fs.readFile(path.join(dir, ".pegas", "context.web.json"), "utf-8"));
    const api = JSON.parse(await fs.readFile(path.join(dir, ".pegas", "context.api.json"), "utf-8"));
    expect(web.service).toBe("web");
    expect(api.service).toBe("api");
    expect(Object.keys(web.services).sort()).toEqual(["api", "redis", "web"]);
    // docker-сервис per-service контекст не получает
    const redisFile = await fs.access(path.join(dir, ".pegas", "context.redis.json")).then(() => true, () => false);
    expect(redisFile).toBe(false);
  });

  it("dryRun не пишет context.json", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-ctx-dry-"));
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
    const gwDir = path.join(dir, "gw");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true, dryRun: true });
    const exists = await fs.access(path.join(dir, ".pegas", "context.json")).then(() => true, () => false);
    expect(exists).toBe(false);
  });
});

describe("connect: TLS-готовность", () => {
  it("docker-шлюз недоступен → tlsTrusted null, маршруты не блокируются", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-tls-"));
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
    const gwDir = path.join(dir, "gw");
    const spy = (await import("bun:test")).spyOn((await import("node:child_process")).default, "spawnSync").mockImplementation((() => {
      // docker exec — отказ: шлюза нет
      return { status: 1, stdout: new Uint8Array(0), stderr: "no container" };
    }) as any);
    try {
      const json = await captureJson(() => handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true, json: true }));
      expect(json.tlsTrusted).toBeNull();
      expect(json.status).toBe("connected");
    } finally {
      spy.mockRestore();
    }
  });
});

async function captureJson(fn: () => Promise<void>): Promise<any> {
  const logs: string[] = [];
  const orig = console.log;
  console.log = ((...args: unknown[]) => { logs.push(args.join(" ")); }) as typeof console.log;
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return JSON.parse(logs.find((l) => l.startsWith("{")) ?? "{}");
}
describe("маршруты по путям", () => {
  it("разрешает host- и docker-цели и сохраняет fallback", async () => {
    const dir = await tmpProject();
    const c = JSON.parse(JSON.stringify(contract));
    c.services.redis.image.development = "node:26";
    c.services.web.routes = { development: [
      { path: "/api", match: "prefix", to: "api" },
      { path: "/assets", match: "exact", to: "redis" },
    ] };
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(c));
    const gwDir = path.join(dir, "gateway");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });
    const output = await fs.readFile(path.join(gwDir, "conf.d", "smoke-app-development.caddy"), "utf8");
    expect(output).toContain("path /api /api/*");
    expect(output).toContain("reverse_proxy host.docker.internal:4000");
    expect(output).toContain("-development-redis:6379");
    expect(output).toContain("reverse_proxy host.docker.internal:3000");
    await handleConnect({ cwd: dir, gatewayDir: gwDir, skipGatewayEnsure: true, skipReload: true, noExit: true });
    expect(await fs.readFile(path.join(gwDir, "conf.d", "smoke-app-development.caddy"), "utf8")).toBe(output);
  });
});

describe("systemd connect", () => {
  it("routes a managed service through the host gateway", async () => {
    const dir = await tmpProject();
    const updated: any = structuredClone(contract);
    updated.services.web.runtime.development.driver = "systemd";
    updated.services.web.systemd = { development: { executable: "bin/web", user: "app", restart: "on-failure", stopTimeoutSec: 10 } };
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(updated));
    const gw = path.join(dir, "gateway");
    await handleConnect({ cwd: dir, gatewayDir: gw, skipGatewayEnsure: true, skipReload: true, noExit: true });
    const content = await fs.readFile(path.join(gw, "conf.d", "smoke-app-development.caddy"), "utf8");
    expect(content).toContain("host.docker.internal:3000");
    expect(content).toContain("driver=systemd");
  });
});
