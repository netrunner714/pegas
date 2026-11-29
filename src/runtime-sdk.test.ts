import { describe, it, expect, beforeEach, afterEach } from "bun:test";

const ctx = {
  project: "exogram",
  projectId: "exogram-996be8f985fb",
  scenario: "development",
  service: "web",
  services: {
    web: {
      driver: "docker",
      port: 3100,
      alias: "exogram-996be8f985fb-development-web",
      scheme: "http",
      internalUrl: "http://exogram-996be8f985fb-development-web:3100",
      domains: ["web.exogram.localhost"],
      url: "https://web.exogram.localhost",
    },
    db: {
      driver: "docker",
      port: 5432,
      alias: "exogram-996be8f985fb-development-db",
      scheme: "postgresql",
      internalUrl: "postgresql://exogram-996be8f985fb-development-db:5432",
    },
  },
  env: { SESSION_COOKIE_SECURE: "false", FEATURE_X: "on" },
};

describe("@netrunner714/pegas/runtime", () => {
  beforeEach(async () => {
    const { _resetForTests } = await import("./runtime-sdk.js");
    _resetForTests();
    process.env.PEGAS_CONTEXT = JSON.stringify(ctx);
    process.env.PEGAS_SECRETS = "GATE_API_KEY,POSTGRES_PASSWORD";
    process.env.GATE_API_KEY = "k-123";
    delete process.env.MISSING_SECRET;
  });
  afterEach(() => {
    delete process.env.PEGAS_CONTEXT;
    delete process.env.PEGAS_SECRETS;
    delete process.env.GATE_API_KEY;
  });

  it("services(): карта сервисов с internalUrl и url", async () => {
    const { services } = await import("./runtime-sdk.js");
    const map = services();
    expect(map.db.internalUrl).toBe("postgresql://exogram-996be8f985fb-development-db:5432");
    expect(map.web.url).toBe("https://web.exogram.localhost");
  });

  it("currentService(): port, домены, rootDomain для cookie", async () => {
    const { currentService } = await import("./runtime-sdk.js");
    const cur = currentService();
    expect(cur.name).toBe("web");
    expect(cur.port).toBe(3100);
    expect(cur.rootDomain).toBe("localhost");
    expect(cur.domains).toEqual(["web.exogram.localhost"]);
  });

  it("currentService(): rootDomain производного домена — точка + две метки", async () => {
    const { currentService, _resetForTests } = await import("./runtime-sdk.js");
    const custom = JSON.parse(JSON.stringify(ctx));
    custom.services.web.domains = ["app.tf2-exchange.com"];
    process.env.PEGAS_CONTEXT = JSON.stringify(custom);
    _resetForTests();
    expect(currentService().rootDomain).toBe(".tf2-exchange.com");
  });

  it("secret(): значение из env; отсутствующий — ошибка со списком ожидаемых", async () => {
    const { secret,
  optionalSecret, PegasRuntimeError } = await import("./runtime-sdk.js");
    expect(secret("GATE_API_KEY")).toBe("k-123");
    expect(() => secret("MISSING_SECRET")).toThrow(PegasRuntimeError);
    try {
      secret("MISSING_SECRET");
    } catch (e) {
      expect((e as Error).message).toContain("GATE_API_KEY");
    }
  });

  it("нет контекста — PegasRuntimeError с инструкцией", async () => {
    delete process.env.PEGAS_CONTEXT;
    const { getContext, _resetForTests } = await import("./runtime-sdk.js");
    _resetForTests();
    expect(() => getContext()).toThrow(/вне pegas-оркестрации/);
  });

  it("битый JSON — понятная ошибка", async () => {
    process.env.PEGAS_CONTEXT = "{oops";
    const { getContext, _resetForTests } = await import("./runtime-sdk.js");
    _resetForTests();
    expect(() => getContext()).toThrow(/невалидный JSON/);
  });

  it("config(): значение из PEGAS_CONTEXT.env; нет ключа — понятная ошибка", async () => {
    const { config, optionalConfig, PegasRuntimeError } = await import("./runtime-sdk.js");
    expect(config("FEATURE_X")).toBe("on");
    expect(config("SESSION_COOKIE_SECURE")).toBe("false");
    expect(optionalConfig("FEATURE_X")).toBe("on");
    expect(optionalConfig("NO_SUCH_KEY")).toBeUndefined();
    expect(() => config("NO_SUCH_KEY")).toThrow(PegasRuntimeError);
    expect(() => config("NO_SUCH_KEY")).toThrow(/pegas\.json/);
  });

  it("config(): контекст без env (старый манифест) — фолбэк на process.env", async () => {
    const { config, _resetForTests } = await import("./runtime-sdk.js");
    const legacy = JSON.parse(JSON.stringify(ctx));
    delete legacy.env;
    process.env.PEGAS_CONTEXT = JSON.stringify(legacy);
    process.env.FEATURE_X = "from-env";
    _resetForTests();
    try {
      expect(config("FEATURE_X")).toBe("from-env");
    } finally {
      delete process.env.FEATURE_X;
    }
  });
});

it("optionalSecret: задан → значение, не задан → undefined без ошибки", async () => {
  const { optionalSecret } = await import("./runtime-sdk.js");
  process.env["OPT_SEC_TEST"] = "val";
  expect(optionalSecret("OPT_SEC_TEST")).toBe("val");
  delete process.env["OPT_SEC_TEST"];
  expect(optionalSecret("OPT_SEC_TEST")).toBeUndefined();
});

it("issue #15: PEGAS_SERVICE выбирает context.<service>.json, а не первый сервис", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const prevCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-sdk-multi-"));
  const { _resetForTests } = await import("./runtime-sdk.js");
  try {
    const services = { ...ctx.services, api: { driver: "docker", port: 4000, scheme: "http" } };
    const base = { project: "multi", projectId: "multi-1", scenario: "development", services };
    await fs.mkdir(path.join(dir, ".pegas"), { recursive: true });
    await fs.writeFile(path.join(dir, ".pegas", "context.web.json"), JSON.stringify({ ...base, service: "web" }));
    await fs.writeFile(
      path.join(dir, ".pegas", "context.api.json"),
      JSON.stringify({ ...base, service: "api", env: { ONLY_API: "1" } })
    );
    process.chdir(dir);
    delete process.env.PEGAS_CONTEXT;
    process.env.PEGAS_SERVICE = "api";
    _resetForTests();
    const { currentService, config } = await import("./runtime-sdk.js");
    expect(currentService().name).toBe("api");
    expect(currentService().port).toBe(4000);
    expect(config("ONLY_API")).toBe("1");
  } finally {
    process.chdir(prevCwd);
    delete process.env.PEGAS_SERVICE;
    _resetForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("issue #15: неизвестный PEGAS_SERVICE — понятная ошибка без выхода за .pegas", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const prevCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-sdk-bad-"));
  const { _resetForTests } = await import("./runtime-sdk.js");
  try {
    await fs.mkdir(path.join(dir, ".pegas"), { recursive: true });
    await fs.writeFile(
      path.join(dir, ".pegas", "context.json"),
      JSON.stringify({ project: "x", projectId: "x", scenario: "development", service: "web", services: { web: { driver: "bun", scheme: "http" } } })
    );
    process.chdir(dir);
    delete process.env.PEGAS_CONTEXT;
    process.env.PEGAS_SERVICE = "postgress";
    _resetForTests();
    const { getContext } = await import("./runtime-sdk.js");
    expect(() => getContext()).toThrow(/отсутствует в контексте.*Доступны: web/);
    process.env.PEGAS_SERVICE = "../escape";
    _resetForTests();
    expect(() => getContext()).toThrow(/не похож на имя сервиса/);
  } finally {
    process.chdir(prevCwd);
    delete process.env.PEGAS_SERVICE;
    _resetForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("issue #17: rootDomain учитывает PSL и явный PEGAS_COOKIE_DOMAIN", async () => {
  const { _resetForTests } = await import("./runtime-sdk.js");
  process.env.PEGAS_CONTEXT = JSON.stringify({
    ...ctx,
    service: "web",
    services: { ...ctx.services, web: { ...ctx.services.web, domains: ["app.example.co.uk"], url: "https://app.example.co.uk" } },
  });
  _resetForTests();
  try {
    const { currentService } = await import("./runtime-sdk.js");
    expect(currentService().rootDomain).toBe(".example.co.uk");
    process.env.PEGAS_COOKIE_DOMAIN = ".custom.example";
    expect(currentService().rootDomain).toBe(".custom.example");
  } finally {
    delete process.env.PEGAS_COOKIE_DOMAIN;
    _resetForTests();
  }
});
