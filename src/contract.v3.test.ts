import { describe, it, expect } from "bun:test";
import { validatePegasContract, getDockerServices, getHostServices, getServiceRole, getServiceExposure, CONTRACT_SCHEMA_URL } from "./contract.js";
import type { PegasContract } from "./types.js";

/** Минимальный валидный v3-контракт — база для мутаций. */
function validContract(): PegasContract {
  return {
    $schema: CONTRACT_SCHEMA_URL,
    projectName: "my-app",
    scenarios: ["development", "stage", "production"],
    gateway: {
      development: { httpPort: 80, httpsPort: 443 },
      stage: { httpPort: 80, httpsPort: 443, acmeEmail: "a@b.co" },
      production: { httpPort: 80, httpsPort: 443, acmeEmail: "a@b.co" },
    },
    services: {
      web: {
        runtime: {
          development: { driver: "bun" },
          stage: { driver: "docker" },
          production: { driver: "docker" },
        },
        build: {
          development: null,
          stage: { context: "." },
          production: { context: "." },
        },
        port: { development: 3000, stage: 3000, production: 3000 },
        domains: {
          development: ["web.my-app.localhost"],
          stage: ["web-stage.example.com"],
          production: ["web.example.com"],
        },
        secrets: ["SESSION_SECRET"],
      },
      redis: {
        runtime: {
          development: { driver: "docker" },
          stage: { driver: "docker" },
          production: { driver: "docker" },
        },
        image: { development: "redis:7", stage: "redis:7", production: "redis:7" },
        port: { development: 6379, stage: 6379, production: 6379 },
        ports: { development: ["6379:6379"], stage: [], production: [] },
      },
    },
  };
}

const paths = (issues: { path: string; message: string }[]) => issues.map((i) => i.path);

describe("v3 валидатор: корень", () => {
  it("валидный контракт без issues", () => {
    expect(validatePegasContract(validContract())).toEqual([]);
  });

  it("scenarios обязателен и непуст", () => {
    for (const bad of [undefined, [], [""]]) {
      const c = validContract();
      (c as any).scenarios = bad;
      const issues = validatePegasContract(c);
      expect(issues.some((i) => i.path === "scenarios" || i.path.startsWith("scenarios"))).toBe(true);
    }
  });

  it("имена сценариев [a-z0-9-]+, без дублей", () => {
    const c = validContract();
    (c as any).scenarios = ["Development", "dev", "dev"];
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "scenarios[0]")).toBe(true);
    expect(issues.some((i) => i.path === "scenarios")).toBe(true);
  });

  it("v2-поля корня отклоняются с подсказкой замены", () => {
    const c: any = validContract();
    c.env = { KEY: "v" };
    c.devGateway = { httpPort: 80 };
    c.runtime = "docker";
    c.secrets = ["A"];
    const issues = validatePegasContract(c);
    for (const p of ["env", "devGateway", "runtime", "secrets"]) {
      expect(issues.some((i) => i.path === p)).toBe(true);
    }
  });
});

describe("v3 валидатор: матрица сценариев (столп 2)", () => {
  it("отсутствующий ключ карты — ошибка", () => {
    const c = validContract();
    delete (c.services.web.port as any).stage;
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "services.web.port" && i.message.includes("stage"))).toBe(true);
  });

  it("лишний ключ (опечатка) — ошибка, не игнор", () => {
    const c = validContract();
    (c.services.web.port as any).produсtion = 3000; // не production
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "services.web.port" && i.message.includes("produсtion"))).toBe(true);
  });

  it("gateway-карта обязана совпадать со scenarios", () => {
    const c = validContract();
    (c.gateway as any).preview = { httpPort: 80, httpsPort: 443 };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "gateway" && i.message.includes("preview"))).toBe(true);
  });

  it("env-скаляр запрещён: каждый ключ — карта", () => {
    const c = validContract();
    (c.services.web as any).env = { LOG: "pretty" };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "services.web.env.LOG")).toBe(true);
  });

  it("env-значения — строки", () => {
    const c = validContract();
    (c.services.web as any).env = { LOG: { development: 1, stage: "x", production: "x" } };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "services.web.env.LOG.development")).toBe(true);
  });
});

describe("v3 валидатор: runtime и драйверы (столп 3)", () => {
  it("driver — только поддерживаемые значения; up-поле запрещено", () => {
    const c = validContract();
    (c.services.redis.runtime as any).development = { driver: "docker", up: "docker compose up" };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "services.redis.runtime.development.up")).toBe(true);
    (c.services.redis.runtime as any).development = { driver: "unknown" };
    expect(validatePegasContract(c).some((i) => i.path === "services.redis.runtime.development.driver")).toBe(true);
  });

  it("host-драйвер несовместим с image/build/command/volumes/ports", () => {
    const c = validContract();
    (c.services.web.image as any) = { development: "node:24", stage: "x", production: "x" };
    (c.services.web.volumes as any) = { development: ["v:/d"], stage: [], production: [] };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.message.includes("image несовместим"))).toBe(true);
    expect(issues.some((i) => i.message.includes("volumes — тома контейнера"))).toBe(true);
  });

  it("docker-сервису нужен image или build в каждом сценарии", () => {
    const c = validContract();
    const api: any = { runtime: { development: { driver: "docker" }, stage: { driver: "docker" }, production: { driver: "docker" } } };
    c.services.api = api;
    const issues = validatePegasContract(c);
    expect(issues.filter((i) => i.message.includes("нужен image или build")).length).toBe(3);
  });
});

describe("v3 валидатор: наружность (столп 4a)", () => {
  it("domains без port — error", () => {
    const c = validContract();
    delete (c.services.web.port as any).stage;
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.message.includes("Домены требуют port"))).toBe(true);
  });

  it("domains при host-драйвере вне development — error; в development — легитимно", () => {
    const c = validContract();
    // development: bun + domains — норм (уже в базовом контракте)
    expect(validatePegasContract(c)).toEqual([]);
    // stage: делаем web host-драйвером с доменами — ошибка
    (c.services.web.runtime as any).stage = { driver: "bun" };
    (c.services.web.runtime as any).production = { driver: "bun" };
    (c.services.web.build as any).stage = null;
    (c.services.web.build as any).production = null;
    const issues = validatePegasContract(c);
    expect(issues.filter((i) => i.path.endsWith("domains") && i.message.includes("bun")).length).toBe(2);
  });

  it("непустой ports вне development без publicHost — error", () => {
    const c = validContract();
    (c.services.redis.ports as any).stage = ["6379:6379"];
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.message.includes("publicHost"))).toBe(true);
  });

  it("publicHost без ports — error; с ports — public-tcp", () => {
    const c = validContract();
    (c.services.redis as any).publicHost = { development: "", stage: "redis.example.com", production: "redis.example.com" };
    (c.services.redis.ports as any).stage = ["6379:6379"];
    (c.services.redis.ports as any).production = ["6379:6379"];
    // development: непустые ports + пустой publicHost допустимы (публичность регулируется по сценариям)
    expect(validatePegasContract(c)).toEqual([]);
    (c.services.redis as any).publicHost = { development: "redis.localhost", stage: "redis.example.com", production: "redis.example.com" };
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("роль и наружность — производные", () => {
    const c = validContract();
    expect(getServiceRole(c.services.web)).toBe("web");
    expect(getServiceRole(c.services.redis)).toBe("infra");
    expect(getServiceExposure(c, "redis", "development")).toBe("public-tcp");
    expect(getServiceExposure(c, "redis", "production")).toBe("closed");
    expect(getServiceExposure(c, "web", "production")).toBe("web");
    expect(getServiceExposure(c, "web", "development")).toBe("web");
  });
});

describe("v3 валидатор: dependsOn (столп 4b)", () => {
  it("массив строк v2 — ошибка формы", () => {
    const c = validContract();
    (c.services.web as any).dependsOn = ["redis"];
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.startsWith("services.web.dependsOn"))).toBe(true);
  });

  it("при host-драйвере допустим только {}", () => {
    const c = validContract();
    (c.services.web as any).dependsOn = {
      development: { redis: { condition: "service_healthy" } },
      stage: {},
      production: {},
    };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.message.includes("host-драйвер"))).toBe(true);
  });

  it("condition обязателен и валиден; ссылка на несуществующий сервис — error", () => {
    const c = validContract();
    (c.services.redis as any).dependsOn = {
      development: {},
      stage: { ghost: {} },
      production: { web: { condition: "service_restarted" } },
    };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.includes("dependsOn.ghost"))).toBe(true);
    expect(issues.some((i) => i.path.includes("dependsOn.web.condition"))).toBe(true);
  });

  it("зависимость от host-сервиса сценария — error", () => {
    const c = validContract();
    (c.services.redis as any).dependsOn = {
      development: {},
      stage: {},
      production: { web: { condition: "service_started" } },
    };
    // web в production — docker, всё ок
    expect(validatePegasContract(c)).toEqual([]);
    (c.services.web.runtime as any).production = { driver: "bun" };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.message.includes("docker-сервиса"))).toBe(true);
  });
});

describe("v3 валидатор: secrets (столп 5)", () => {
  it("имена [A-Z0-9_]+", () => {
    const c = validContract();
    (c.services.web as any).secrets = ["lowercase"];
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path === "services.web.secrets")).toBe(true);
  });

  it("healthcheck-формы по драйверу", () => {
    const c = validContract();
    (c.services.web as any).healthcheck = { development: { test: ["CMD", "x"] }, stage: "http://x/health", production: "http://x/health" };
    // development — bun: объект вместо строки — ошибка
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.message.includes("host-сервиса healthcheck"))).toBe(true);
    (c.services.web as any).healthcheck = { development: "http://localhost:3000/h", stage: { test: ["CMD", "x"] }, production: null };
    expect(validatePegasContract(c)).toEqual([]);
  });
});

describe("v3: выборка сервисов по драйверу", () => {
  it("getDockerServices/getHostServices делят контракт по сценарию", () => {
    const c = validContract();
    expect(Object.keys(getDockerServices(c, "development"))).toEqual(["redis"]);
    expect(Object.keys(getHostServices(c, "development"))).toEqual(["web"]);
    expect(Object.keys(getDockerServices(c, "production"))).toEqual(["web", "redis"]);
    expect(Object.keys(getHostServices(c, "production"))).toEqual([]);
  });
});

describe("v3: service discovery (pegas://)", () => {
  const base = {
    projectName: "disc",
    scenarios: ["development", "production"],
    gateway: {
      development: { httpPort: 80, httpsPort: 443 },
      production: { httpPort: 80, httpsPort: 443 },
    },
    services: {
      redis: {
        runtime: { development: { driver: "docker" }, production: { driver: "docker" } },
        image: { development: "redis:7-alpine", production: "redis:7-alpine" },
        port: { development: 6379, production: 6379 },
      },
      worker: {
        runtime: { development: { driver: "docker" }, production: { driver: "docker" } },
        image: { development: "node:24", production: "node:24" },
        env: {
          REDIS_URL: { development: "pegas://redis", production: "pegas://redis" },
        },
      },
    },
  };

  it("pegas:// на docker-сервис с port — валиден", () => {
    expect(validatePegasContract(base as any)).toEqual([]);
  });

  it("pegas:// на несуществующий сервис — ошибка с подсказкой", () => {
    const bad = JSON.parse(JSON.stringify(base));
    bad.services.worker.env.REDIS_URL = { development: "pegas://no-such", production: "pegas://no-such" };
    const issues = validatePegasContract(bad as any);
    expect(issues.some((i: any) => i.message.includes("no-such"))).toBe(true);
  });

  it("pegas:// на сервис без port — ошибка", () => {
    const bad = JSON.parse(JSON.stringify(base));
    delete bad.services.redis.port;
    const issues = validatePegasContract(bad as any);
    expect(issues.some((i: any) => i.message.includes("internalUrl требует логический порт"))).toBe(true);
  });

  it("pegas:// на host-драйвер (bun) — ошибка", () => {
    const bad = JSON.parse(JSON.stringify(base));
    bad.services.redis.runtime = { development: { driver: "bun" }, production: { driver: "bun" } };
    delete bad.services.redis.image;
    delete bad.services.redis.port;
    const issues = validatePegasContract(bad as any);
    expect(issues.some((i: any) => i.message.includes("host-драйвер"))).toBe(true);
  });
});

describe("v3: publicHost — строка, не объект", () => {
  it("объект {host, port} в publicHost — ошибка с подсказкой", () => {
    const bad: any = {
      projectName: "ph",
      scenarios: ["development", "production"],
      gateway: {
        development: { httpPort: 80, httpsPort: 443 },
        production: { httpPort: 80, httpsPort: 443 },
      },
      services: {
        db: {
          runtime: { development: { driver: "docker" }, production: { driver: "docker" } },
          image: { development: "postgres:18-alpine", production: "postgres:18-alpine" },
          port: { development: 5432, production: 5432 },
          ports: { development: ["5432:5432"], production: ["5432:5432"] },
          publicHost: {
            development: { host: "db.example.localhost", port: 5432 },
            production: { host: "db.example.com", port: 5432 },
          },
        },
      },
    };
    const issues = validatePegasContract(bad);
    expect(issues.some((i: any) => i.path.includes("publicHost") && i.message.includes("DNS-имя"))).toBe(true);
  });
});

describe("v3 валидатор: scope/shared — разделяемый пул (issue #29)", () => {
  function sharedRedis(): PegasContract {
    const c = validContract();
    (c.services.redis as any).scope = { development: "shared", stage: "isolated", production: "isolated" };
    (c.services.redis as any).shared = { development: { name: "myapp_cache" }, stage: null, production: null };
    return c;
  }

  it("валидный shared redis — без issues", () => {
    expect(validatePegasContract(sharedRedis())).toEqual([]);
  });

  it("валидный shared postgres с объявленным секретом — без issues", () => {
    const c = validContract();
    (c.services as any).db = {
      runtime: { development: { driver: "docker" }, stage: { driver: "docker" }, production: { driver: "docker" } },
      image: { development: "postgres:18-alpine", stage: "postgres:18-alpine", production: "postgres:18-alpine" },
      port: { development: 5432, stage: 5432, production: 5432 },
      scope: { development: "shared", stage: "isolated", production: "isolated" },
      shared: { development: { name: "myapp_db", secret: "DB_PASSWORD" }, stage: null, production: null },
      secrets: ["DB_PASSWORD"],
    };
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("неизвестное значение scope — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis as any).scope.development = "cluster";
    expect(validatePegasContract(c).some((i) => i.message.includes("других значений нет"))).toBe(true);
  });

  it("shared без shared-объекта — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis as any).shared = { development: null, stage: null, production: null };
    expect(validatePegasContract(c).some((i) => i.message.includes("требует объект"))).toBe(true);
  });

  it("shared без scope — ошибка", () => {
    const c = validContract();
    (c.services.redis as any).shared = { development: { name: "myapp_cache" }, stage: null, production: null };
    expect(validatePegasContract(c).some((i) => i.message.includes("без scope"))).toBe(true);
  });

  it("имя арендатора вне [a-z_][a-z0-9_]* — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis as any).shared.development.name = "My-App";
    expect(validatePegasContract(c).some((i) => i.message.includes("Имя арендатора"))).toBe(true);
  });

  it("shared с bun-драйвером — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis.runtime as any).development = { driver: "bun" };
    expect(validatePegasContract(c).some((i) => i.message.includes('несовместим с driver: "bun"'))).toBe(true);
  });

  it("shared с build — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis as any).build = { development: { context: "." }, stage: null, production: null };
    expect(validatePegasContract(c).some((i) => i.message.includes("build несовместим"))).toBe(true);
  });

  it("shared с неподдерживаемым образом и без образа — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis.image as any).development = "nginx:1";
    expect(validatePegasContract(c).some((i) => i.message.includes("не является поддерживаемой разделяемой инфраструктурой"))).toBe(true);
    const noImage = sharedRedis();
    delete (noImage.services.redis.image as any).development;
    expect(validatePegasContract(noImage).some((i) => i.message.includes("требует публичный образ"))).toBe(true);
  });

  it("shared без port — ошибка", () => {
    const c = sharedRedis();
    delete (c.services.redis.port as any).development;
    expect(validatePegasContract(c).some((i) => i.message.includes("требует port"))).toBe(true);
  });

  it("shared с volumes и dependsOn — ошибка", () => {
    const c = sharedRedis();
    (c.services.redis as any).volumes = { development: ["data:/data"], stage: [], production: [] };
    expect(validatePegasContract(c).some((i) => i.message.includes("volumes несовместимы"))).toBe(true);
    const d = sharedRedis();
    (d.services.redis as any).dependsOn = { development: { web: { condition: "service_started" } }, stage: {}, production: {} };
    expect(validatePegasContract(d).some((i) => i.message.includes("dependsOn несовместим"))).toBe(true);
  });

  it("shared.secret: необъявленный и плохой формат — ошибка, объявленный — ок", () => {
    const undeclared = sharedRedis();
    (undeclared.services.redis as any).shared.development.secret = "REDIS_PASSWORD";
    expect(validatePegasContract(undeclared).some((i) => i.message.includes("не объявлен в services.redis.secrets"))).toBe(true);
    const badFormat = sharedRedis();
    (badFormat.services.redis as any).shared.development.secret = "lowercase";
    expect(validatePegasContract(badFormat).some((i) => i.message.includes("имя секретного ключа"))).toBe(true);
    const ok = sharedRedis();
    (ok.services.redis as any).shared.development.secret = "REDIS_PASSWORD";
    (ok.services.redis as any).secrets = ["REDIS_PASSWORD"];
    expect(validatePegasContract(ok)).toEqual([]);
  });
});

describe("v3 валидатор: networkAliases", () => {
  it("валидная DNS-метка принимается", () => {
    const c = validContract();
    (c.services.redis as any).networkAliases = {
      development: ["egress-proxy"],
      stage: ["egress-proxy"],
      production: ["egress-proxy"],
    };
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("некорректная DNS-метка — ошибка", () => {
    for (const bad of ["Egress", "egress_proxy", "-egress", "egress-", "a".repeat(64)]) {
      const c = validContract();
      (c.services.redis as any).networkAliases = { development: [bad], stage: [], production: [] };
      expect(validatePegasContract(c).some((i) => i.message.includes("Некорректный алиас"))).toBe(true);
    }
  });

  it("дубликат алиаса внутри сценария — ошибка", () => {
    const c = validContract();
    (c.services.redis as any).networkAliases = { development: [], stage: ["egress-proxy"], production: [] };
    (c.services.web as any).networkAliases = { development: [], stage: ["egress-proxy"], production: [] };
    expect(validatePegasContract(c).some((i) => i.message.includes("уже занят сервисом"))).toBe(true);
  });

  it("один алиас в разных сценариях — не конфликт", () => {
    const c = validContract();
    (c.services.redis as any).networkAliases = { development: [], stage: ["egress-proxy"], production: [] };
    (c.services.web as any).networkAliases = { development: [], stage: [], production: ["egress-proxy"] };
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("host-сервису алиас в сети не нужен — ошибка", () => {
    const c = validContract();
    (c.services.web as any).networkAliases = { development: ["egress-proxy-dev"], stage: [], production: [] };
    expect(validatePegasContract(c).some((i) => i.message.includes('несовместимы с driver: "bun"'))).toBe(true);
  });
});

describe("v3 валидатор: shared-пул с фиксированным портом (issue #35)", () => {
  it("shared postgres с портом ≠ 5432 — ошибка до деплоя", () => {
    const c = validContract();
    (c.services as any).db = {
      runtime: { development: { driver: "docker" }, stage: { driver: "docker" }, production: { driver: "docker" } },
      image: { development: "postgres:18-alpine", stage: "postgres:18-alpine", production: "postgres:18-alpine" },
      port: { development: 15432, stage: 5432, production: 5432 },
      scope: { development: "shared", stage: "isolated", production: "isolated" },
      shared: { development: { name: "myapp_db" }, stage: null, production: null },
    };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.includes("port") && i.message.includes("5432") && i.message.includes("15432"))).toBe(true);
  });

  it("shared redis с портом ≠ 6379 — ошибка до деплоя", () => {
    const c = validContract();
    (c.services.redis as any).scope = { development: "shared", stage: "isolated", production: "isolated" };
    (c.services.redis as any).shared = { development: { name: "myapp_cache" }, stage: null, production: null };
    (c.services.redis as any).port.development = 6380;
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.includes("port") && i.message.includes("6379"))).toBe(true);
  });
});

describe("v3 валидатор: cors policy (issue #12)", () => {
  it("wildcard origin запрещён — CORS только из явного allowlist", () => {
    const c = validContract();
    (c.services.web as any).cors = {
      development: ["https://app.my-app.localhost"],
      stage: { origins: ["*"], credentials: true },
      production: false,
    };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.includes("cors") && i.message.includes("wildcard"))).toBe(true);
  });

  it("объект cors с явным credentials проходит валидацию", () => {
    const c = validContract();
    (c.services.web as any).cors = {
      development: true,
      stage: { origins: ["https://app.example.com"], credentials: true, methods: ["GET", "POST"], maxAge: 600 },
      production: false,
    };
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("невалидный credentials отклоняется", () => {
    const c = validContract();
    (c.services.web as any).cors = {
      development: false,
      stage: { origins: ["https://app.example.com"], credentials: "yes" },
      production: false,
    };
    expect(validatePegasContract(c).some((i) => i.path.includes("cors.credentials"))).toBe(true);
  });
});

describe("v3 валидатор: строгая грамматика доменов (issue #11)", () => {
  function withDomain(domain: string): ReturnType<typeof validatePegasContract> {
    const c = validContract();
    (c.services.web as any).domains.production = [domain];
    return validatePegasContract(c);
  }

  it("перевод строки в домене — ошибка", () => {
    expect(withDomain("api.example.com\n").some((i) => i.path.includes("domains") && i.message.includes("управляющие"))).toBe(true);
  });

  it("пробел внутри домена — ошибка", () => {
    expect(withDomain("api example.com").some((i) => i.message.includes("управляющие"))).toBe(true);
  });

  it("wildcard-домен — ошибка", () => {
    expect(withDomain("*.example.com").some((i) => i.message.includes("wildcard"))).toBe(true);
  });

  it("подчёркивание в метке — ошибка", () => {
    expect(withDomain("api_test.example.com").some((i) => i.message.includes("DNS-метка"))).toBe(true);
  });

  it("IDN проверяется в punycode-форме и принимается", () => {
    expect(withDomain("приложение.рф")).toEqual([]);
  });
});

describe("v3 валидатор: gateway settings машинного уровня (issue #6)", () => {
  function withGateway(mutate: (gw: any) => void) {
    const c = validContract();
    for (const scenario of ["development", "stage", "production"]) mutate(c.gateway[scenario]);
    return c;
  }

  it("порт, отличный от эффективного порта шлюза машины, — ошибка", () => {
    const prev = process.env.PEGAS_GATEWAY_HTTP_PORT;
    process.env.PEGAS_GATEWAY_HTTP_PORT = "8080";
    try {
      const c = withGateway((gw) => { gw.httpPort = 80; });
      expect(validatePegasContract(c).some((i) => i.path.includes("httpPort") && i.message.includes("8080"))).toBe(true);
      const ok = withGateway((gw) => { gw.httpPort = 8080; });
      expect(validatePegasContract(ok)).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.PEGAS_GATEWAY_HTTP_PORT;
      else process.env.PEGAS_GATEWAY_HTTP_PORT = prev;
    }
  });

  it("admin: true отклоняется — endpoint только loopback", () => {
    const c = withGateway((gw) => { gw.admin = true; });
    expect(validatePegasContract(c).some((i) => i.path.includes("admin") && i.message.includes("loopback"))).toBe(true);
    const ok = withGateway((gw) => { gw.admin = false; });
    expect(validatePegasContract(ok)).toEqual([]);
  });

  it("невалидный acmeEmail отклоняется, корректный принимается", () => {
    const bad = withGateway((gw) => { gw.acmeEmail = "not-an-email"; });
    expect(validatePegasContract(bad).some((i) => i.path.includes("acmeEmail"))).toBe(true);
    const ok = withGateway((gw) => { gw.acmeEmail = "ops@example.com"; });
    expect(validatePegasContract(ok)).toEqual([]);
  });
});

describe("v3 валидатор: protocol service discovery (issue #16)", () => {
  it("известные и custom-схемы принимаются", () => {
    for (const protocol of ["http", "https", "grpc", "postgresql", "mysql", "mongodb", "amqp", "custom+v1"]) {
      const c = validContract();
      (c.services.redis as any).protocol = { development: protocol, stage: protocol, production: protocol };
      expect(validatePegasContract(c)).toEqual([]);
    }
  });

  it("невалидные схемы отклоняются с путём до поля", () => {
    for (const protocol of ["HTTP", "1http", "postgres://", "", "gr pc"]) {
      const c = validContract();
      (c.services.redis as any).protocol = { development: protocol, stage: protocol, production: protocol };
      const issues = validatePegasContract(c);
      expect(issues.some((i) => i.path.includes("protocol"))).toBe(true);
    }
  });

  it("egress-сервис допускает только protocol: http", () => {
    const c = validContract();
    (c.services as any).egress = {
      runtime: { development: { driver: "docker" }, stage: { driver: "docker" }, production: { driver: "docker" } },
      image: { development: "ghcr.io/xtls/xray-core:26.11.9", stage: "ghcr.io/xtls/xray-core:26.11.9", production: "ghcr.io/xtls/xray-core:26.11.9" },
      port: { development: 10809, stage: 10809, production: 10809 },
      secrets: ["EGRESS_VLESS_URL"],
      egress: { secret: "EGRESS_VLESS_URL" },
      protocol: { development: "tcp", stage: "tcp", production: "tcp" },
    };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.includes("protocol") && i.message.includes("egress-сервис"))).toBe(true);
  });
});

describe("issue #8: strategy обновления сервиса", () => {
  it("recreate и blue-green принимаются на docker-сервисе с доменами", () => {
    const c = validContract();
    (c.services.web as any).strategy = { development: "recreate", stage: "blue-green", production: "blue-green" };
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("неизвестное значение — ошибка с ruleId и allowedValues", () => {
    const c = validContract();
    (c.services.redis as any).strategy = { development: "canary", stage: "canary", production: "canary" };
    const issue = validatePegasContract(c).find((i) => i.path.includes("strategy"));
    expect(issue).toMatchObject({ ruleId: "contract.strategy", allowedValues: ["recreate", "blue-green"] });
  });

  it("blue-green несовместим с host-драйвером, volumes, shared, egress и backup", () => {
    const cases: Array<(c: any) => void> = [
      (c) => { c.services.web.strategy = { development: "blue-green", stage: "blue-green", production: "blue-green" }; },
      (c) => { c.services.web.strategy = { development: "recreate", stage: "blue-green", production: "blue-green" }; c.services.web.volumes = { development: [], stage: ["data:/data"], production: [] }; },
      (c) => { c.services.web.strategy = { development: "recreate", stage: "blue-green", production: "blue-green" }; c.services.web.scope = { development: "isolated", stage: "shared", production: "isolated" }; },
    ];
    for (const mutate of cases) {
      const c = validContract();
      mutate(c);
      expect(validatePegasContract(c).some((i) => i.path.includes("strategy"))).toBe(true);
    }
  });

  it("больше одного blue-green сервиса в сценарии — ошибка", () => {
    const c = validContract();
    (c.services.web as any).strategy = { development: "recreate", stage: "blue-green", production: "recreate" };
    (c.services.redis as any).strategy = { development: "recreate", stage: "blue-green", production: "recreate" };
    expect(validatePegasContract(c).some((i) => i.message.includes("один сервис"))).toBe(true);
  });
});

describe("маршруты по путям", () => {
  it("принимает маршруты к сервису в каждом сценарии", () => {
    const c = validContract();
    c.services.api = { ...c.services.redis, image: { development: "node:26", stage: "node:26", production: "node:26" } };
    c.services.web.routes = Object.fromEntries(c.scenarios.map((sc) => [sc, [{ path: "/api", match: "prefix", to: "api" }]]));
    expect(validatePegasContract(c)).toEqual([]);
  });

  it("отклоняет отсутствующую цель, небезопасные пути и неоднозначные дубли", () => {
    const c = validContract();
    c.services.web.routes = {
      development: [
        { path: "/api", match: "prefix", to: "missing" },
        { path: "/api", match: "prefix", to: "redis" },
        { path: "/bad/{env.X}", match: "exact", to: "redis" },
      ], stage: [], production: [],
    };
    const issues = validatePegasContract(c);
    expect(issues.some((i) => i.path.endsWith(".to"))).toBe(true);
    expect(issues.some((i) => i.message.includes("Повторяющийся"))).toBe(true);
    expect(issues.some((i) => i.path.endsWith(".path"))).toBe(true);
  });
});

describe("hostCommand и hostCwd", () => {
  it("принимает команды только для host-сценариев", () => {
    const c = validContract();
    c.services.web.hostCommand = { development: ["bun", "run", "dev"], stage: null, production: null };
    c.services.web.hostCwd = { development: "apps/web", stage: null, production: null };
    expect(validatePegasContract(c)).toEqual([]);
  });
  it("отклоняет docker-команду, неполную карту и выход из проекта", () => {
    const c = validContract();
    c.services.web.hostCommand = { development: ["bun"], stage: ["node"], production: [] };
    c.services.web.hostCwd = { development: "../outside", stage: null } as any;
    const problems = validatePegasContract(c);
    expect(problems.some((i) => i.path.includes("hostCommand") && i.message.includes("docker"))).toBe(true);
    expect(problems.some((i) => i.path.includes("hostCommand") && i.message.includes("непустой"))).toBe(true);
    expect(problems.some((i) => i.path.includes("hostCwd") && i.message.includes("относительный"))).toBe(true);
    expect(problems.some((i) => i.path.endsWith("hostCwd") && i.message.includes("production"))).toBe(true);
  });
});

describe("systemd contract", () => {
  it("accepts managed dependencies while retaining bun restrictions", () => {
    const c = validContract();
    c.services.web.runtime.production = { driver: "systemd" };
    c.services.web.build!.production = null;
    c.services.web.systemd = { development: null, stage: null, production: { executable: "bin/api", user: "app", restart: "on-failure", stopTimeoutSec: 30 } };
    c.services.web.dependsOn = { development: {}, stage: {}, production: { redis: { condition: "service_healthy" } } };
    expect(validatePegasContract(c)).toEqual([]);
    c.services.web.dependsOn.development = { redis: { condition: "service_started" } };
    expect(validatePegasContract(c).some((issue) => issue.path.includes("dependsOn"))).toBe(true);
  });

  it("rejects malformed managed options", () => {
    const c = validContract();
    c.services.web.runtime.production = { driver: "systemd" };
    c.services.web.build!.production = null;
    c.services.web.systemd = { development: null, stage: null, production: { executable: "", user: "", restart: "no", stopTimeoutSec: 0 } };
    const issues = validatePegasContract(c);
    expect(issues.filter((issue) => issue.path.includes("systemd")).length).toBeGreaterThanOrEqual(3);
  });
});

describe("systemd readiness", () => {
  it("requires a loopback HTTP URL and healthcheck for healthy dependencies", () => {
    const c = validContract();
    c.services.web.runtime.production = { driver: "systemd" };
    c.services.web.build!.production = null;
    c.services.web.systemd = { development: null, stage: null, production: { executable: "bin/api", user: "app", restart: "on-failure", stopTimeoutSec: 30 } };
    c.services.redis.dependsOn = { development: {}, stage: {}, production: { web: { condition: "service_healthy" } } };
    expect(validatePegasContract(c).some((i) => i.path.includes("dependsOn.web"))).toBe(true);
    c.services.web.healthcheck = { development: null, stage: null, production: "https://example.com/health" };
    expect(validatePegasContract(c).some((i) => i.path.includes("healthcheck"))).toBe(true);
    c.services.web.healthcheck.production = "http://127.0.0.1:8080/health";
    expect(validatePegasContract(c)).toEqual([]);
  });
});
