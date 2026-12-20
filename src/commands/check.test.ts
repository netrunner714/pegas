import { describe, it, expect, spyOn } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { auditRepository, handleCheck } from "./check.js";

/** Минимальный валидный v3-контракт для аудита. */
const validContract = {
  projectName: "clean-project",
  scenarios: ["development"],
  gateway: { development: { httpPort: 80, httpsPort: 443 } },
  services: {
    web: {
      runtime: { development: { driver: "docker" } },
      image: { development: "node:24" },
      port: { development: 3000 },
      secrets: ["DB_URL", "APP_KEY"],
    },
  },
};

describe("pegas check command (v3)", () => {
  it("auditRepository: валидный репозиторий — valid=true, ошибок нет", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-valid-"));
    try {
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(validContract, null, 2));
      await fs.writeFile(path.join(tmp, ".gitignore"), ".env\n.pegas\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env"), "DB_URL=postgres://...\nAPP_KEY=secret123\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env.example"), "DB_URL=\nAPP_KEY=\n", "utf-8");

      const result = await auditRepository(tmp);
      expect(result.valid).toBe(true);
      expect(result.hasErrors).toBe(false);
      expect(result.contractExists).toBe(true);
      expect(result.contractIssues).toEqual([]);
      expect(result.gitignoreIssues).toEqual([]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("auditRepository: отсутствие контракта, секретов и .gitignore — ошибки", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-err-"));
    try {
      // Нет pegas.json
      const result1 = await auditRepository(tmp);
      expect(result1.valid).toBe(false);
      expect(result1.contractExists).toBe(false);

      // Контракт с секретами, но без .env и .gitignore
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(validContract), "utf-8");
      const result2 = await auditRepository(tmp);
      expect(result2.valid).toBe(false);
      expect(result2.errors.some((e) => e.includes("not found"))).toBe(true);
      expect(result2.gitignoreIssues.length).toBeGreaterThan(0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("auditRepository: v2-контракт (runtime в корне) отклоняется с подсказками", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-v2-"));
    try {
      const legacy = { projectName: "x", runtime: "docker", secrets: ["A"], services: { web: { port: 80 } } };
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(legacy), "utf-8");
      await fs.writeFile(path.join(tmp, ".gitignore"), ".env\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env"), "A=1\n", "utf-8");

      const result = await auditRepository(tmp);
      expect(result.valid).toBe(false);
      const paths = result.contractIssues.map((i) => i.path);
      expect(paths).toContain("runtime");
      expect(paths).toContain("secrets");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("handleCheck: JSON-вывод и noExit", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-cli-"));
    try {
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(validContract), "utf-8");
      await fs.writeFile(path.join(tmp, ".gitignore"), ".pegas\n.env\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env"), "DB_URL=1\nAPP_KEY=1\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env.example"), "DB_URL=\nAPP_KEY=\n", "utf-8");

      const logs: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((msg) => logs.push(String(msg)));
      try {
        await handleCheck({ cwd: tmp, json: true, noExit: true });
      } finally {
        spy.mockRestore();
      }

      const parsed = JSON.parse(logs[0]);
      expect(parsed.valid).toBe(true);
      expect(parsed.contractExists).toBe(true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("handleCheck: текстовый режим подсвечивает недостающие секреты", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-term-"));
    try {
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(validContract), "utf-8");
      await fs.writeFile(path.join(tmp, ".gitignore"), ".pegas\n.env\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env"), "OTHER=val\n", "utf-8");

      const logs: string[] = [];
      const errors: string[] = [];
      const spyLog = spyOn(console, "log").mockImplementation((msg) => logs.push(String(msg)));
      const spyErr = spyOn(console, "error").mockImplementation((msg) => errors.push(String(msg)));
      try {
        await handleCheck({ cwd: tmp, json: false, noExit: true });
      } finally {
        spyLog.mockRestore();
        spyErr.mockRestore();
      }

      const allOutput = [...logs, ...errors].join("\n");
      expect(allOutput.length).toBeGreaterThan(0);
      expect(allOutput).toContain("DB_URL");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("auditRepository: режим CI (ci=true) проходит успешно без физического .env при валидном .env.example", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-ci-"));
    try {
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(validContract, null, 2));
      await fs.writeFile(path.join(tmp, ".gitignore"), ".env\n.pegas\n", "utf-8");
      await fs.writeFile(path.join(tmp, ".env.example"), "DB_URL=\nAPP_KEY=\n", "utf-8");

      // Без ci: падает, так как нет .env
      const resNormal = await auditRepository(tmp, { ci: false });
      expect(resNormal.valid).toBe(false);
      expect(resNormal.errors.some((e) => e.includes("not found"))).toBe(true);

      // С ci: проходит чисто
      const resCi = await auditRepository(tmp, { ci: true });
      expect(resCi.valid).toBe(true);
      expect(resCi.hasErrors).toBe(false);
      expect(resCi.secretsCheck?.isCi).toBe(true);
      expect(resCi.secretsCheck?.envExists).toBe(false);

      // handleCheck в режиме CI
      const logs: string[] = [];
      const spyLog = spyOn(console, "log").mockImplementation((msg) => logs.push(String(msg)));
      try {
        await handleCheck({ cwd: tmp, ci: true, noExit: true });
      } finally {
        spyLog.mockRestore();
      }
      const out = logs.join("\n");
      expect(out).toContain("CI mode: physical .env not required");
      expect(out).toContain("Strict 1:1 secrets parity verified across contract and .env.example (CI mode)");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("check: git-гигиена .env.example (шаблон секретов коммитится)", () => {
  it("маска .env* без !.env.example → warning с рецептом", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-ex-"));
    await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify({
      projectName: "ex-check",
      scenarios: ["development"],
      gateway: { development: { httpPort: 80, httpsPort: 443 } },
      services: {
        web: {
          runtime: { development: { driver: "docker" } },
          image: { development: "node:24" },
          port: { development: 3000 },
          secrets: ["A_SECRET"],
        },
      },
    }));
    await fs.writeFile(path.join(tmp, ".gitignore"), ".pegas\n.env*\n");
    await fs.writeFile(path.join(tmp, ".env.example"), "A_SECRET=\n");
    await fs.writeFile(path.join(tmp, ".env"), "A_SECRET=x\n");
    const result = await auditRepository(tmp);
    expect(result.gitignoreIssues.some((i) => i.includes(".env.example") && i.includes("!.env.example"))).toBe(true);
  });

  it("маска .env* с !.env.example → чисто", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-ex2-"));
    await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify({
      projectName: "ex-check2",
      scenarios: ["development"],
      gateway: { development: { httpPort: 80, httpsPort: 443 } },
      services: {
        web: {
          runtime: { development: { driver: "docker" } },
          image: { development: "node:24" },
          port: { development: 3000 },
          secrets: ["A_SECRET"],
        },
      },
    }));
    await fs.writeFile(path.join(tmp, ".gitignore"), ".pegas\n.env*\n!.env.example\n");
    await fs.writeFile(path.join(tmp, ".env.example"), "A_SECRET=\n");
    await fs.writeFile(path.join(tmp, ".env"), "A_SECRET=x\n");
    const result = await auditRepository(tmp);
    expect(result.gitignoreIssues.some((i) => i.includes(".env.example"))).toBe(false);
  });
});

describe("check: легаси Caddyfile в репо (маршруты — через pegas.json)", () => {
  async function repoWith(extra?: (dir: string) => Promise<void>) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-caddy-"));
    await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify({
      projectName: "caddy-check",
      scenarios: ["development"],
      gateway: { development: { httpPort: 80, httpsPort: 443 } },
      services: {
        web: {
          runtime: { development: { driver: "docker" } },
          image: { development: "node:24" },
          port: { development: 3000 },
          secrets: ["A_SECRET"],
        },
      },
    }));
    await fs.writeFile(path.join(tmp, ".gitignore"), ".pegas\n.env*\n!.env.example\n");
    await fs.writeFile(path.join(tmp, ".env.example"), "A_SECRET=\n");
    await fs.writeFile(path.join(tmp, ".env"), "A_SECRET=x\n");
    if (extra) await extra(tmp);
    return tmp;
  }

  it("Caddyfile в подкаталоге → warning с рецептом объявить через pegas.json", async () => {
    const tmp = await repoWith(async (dir) => {
      await fs.mkdir(path.join(dir, "game_client"), { recursive: true });
      await fs.writeFile(path.join(dir, "game_client", "Caddyfile"), "localhost {\n}\n");
    });
    const result = await auditRepository(tmp);
    expect(result.warnings.some((w) => w.includes("Caddyfile") && w.includes("game_client/Caddyfile"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("pegas.json"))).toBe(true);
  });

  it("caddy.json в корне — тоже ловится", async () => {
    const tmp = await repoWith(async (dir) => {
      await fs.writeFile(path.join(dir, "caddy.json"), "{}");
    });
    const result = await auditRepository(tmp);
    expect(result.warnings.some((w) => w.includes("caddy.json"))).toBe(true);
  });

  it("без Caddyfile — чисто (warning не появляется)", async () => {
    const tmp = await repoWith();
    const result = await auditRepository(tmp);
    expect(result.warnings.some((w) => w.includes("Caddyfile"))).toBe(false);
  });

  it("Caddyfile внутри .pegas/ или node_modules/ не считается легаси репо", async () => {
    const tmp = await repoWith(async (dir) => {
      await fs.mkdir(path.join(dir, ".pegas"), { recursive: true });
      await fs.writeFile(path.join(dir, ".pegas", "Caddyfile"), "# runtime\n");
    });
    const result = await auditRepository(tmp);
    expect(result.warnings.some((w) => w.includes("Caddyfile") && w.includes(".pegas"))).toBe(false);
  });
});

describe("check: Caddyfile, копируемый в Docker-образ — не легаси", () => {
  async function repoWith(extra?: (dir: string) => Promise<void>) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-dk-"));
    await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify({
      projectName: "dk-check",
      scenarios: ["development"],
      gateway: { development: { httpPort: 80, httpsPort: 443 } },
      services: {
        web: {
          runtime: { development: { driver: "docker" } },
          image: { development: "node:24" },
          port: { development: 3000 },
          secrets: ["A_SECRET"],
        },
      },
    }));
    await fs.writeFile(path.join(tmp, ".gitignore"), ".pegas\n.env*\n!.env.example\n");
    await fs.writeFile(path.join(tmp, ".env.example"), "A_SECRET=\n");
    await fs.writeFile(path.join(tmp, ".env"), "A_SECRET=x\n");
    if (extra) await extra(tmp);
    return tmp;
  }

  it("Caddyfile + Dockerfile с COPY этого файла → НЕ алерт (контейнерная статика)", async () => {
    const tmp = await repoWith(async (dir) => {
      await fs.writeFile(path.join(dir, "Dockerfile"), "FROM caddy:2-alpine\nCOPY game_client/Caddyfile /etc/caddy/Caddyfile\n");
      await fs.mkdir(path.join(dir, "game_client"), { recursive: true });
      await fs.writeFile(path.join(dir, "game_client", "Caddyfile"), ":80 {\n}\n");
    });
    const result = await auditRepository(tmp);
    expect(result.warnings.some((w) => w.includes("Caddyfile"))).toBe(false);
  });

  it("Caddyfile БЕЗ ссылки из Dockerfile → алерт остаётся", async () => {
    const tmp = await repoWith(async (dir) => {
      await fs.mkdir(path.join(dir, "game_client"), { recursive: true });
      await fs.writeFile(path.join(dir, "game_client", "Caddyfile"), ":80 {\n}\n");
    });
    const result = await auditRepository(tmp);
    expect(result.warnings.some((w) => w.includes("Caddyfile") && w.includes("game_client/Caddyfile"))).toBe(true);
  });
});

describe("check: Next.js allowedDevOrigins (issue #28)", () => {
  /**
   * Валидный репозиторий с dev-доменами зоны .localhost и проектом на Next.js.
   * Секреты не объявлены: аудит проверяет только предупреждение о Next.js,
   * поэтому .env не нужен и ошибки секретов не шумят.
   */
  async function nextjsRepo(opts: {
    domains: string[];
    configName?: string;
    configText?: string;
    next?: string;
  }): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-next-"));
    const web: Record<string, unknown> = {
      runtime: { development: { driver: "bun" } },
      build: { development: null },
      port: { development: 3000 },
    };
    if (opts.domains.length > 0) web.domains = { development: opts.domains };
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify({
      projectName: "next-app",
      scenarios: ["development"],
      gateway: { development: { httpPort: 80, httpsPort: 443 } },
      services: { web },
    }, null, 2));
    await fs.writeFile(path.join(dir, ".gitignore"), ".pegas\n.env*\n!.env.example\n");
    await fs.writeFile(path.join(dir, ".env.example"), "");
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({
      name: "next-app",
      dependencies: { next: opts.next ?? "15.5.0", react: "19.0.0" },
    }));
    if (opts.configName) await fs.writeFile(path.join(dir, opts.configName), opts.configText ?? "");
    return dir;
  }

  it("непокрытые dev-домены → warning и nextjsIssues, valid остаётся true", async () => {
    const dir = await nextjsRepo({
      domains: ["next-app.localhost", "api.next-app.localhost"],
      configName: "next.config.ts",
      configText: "export default { reactStrictMode: true };",
    });
    try {
      const result = await auditRepository(dir);
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.nextjsIssues.length).toBe(1);
      expect(result.warnings).toEqual(expect.arrayContaining(result.nextjsIssues));
      expect(result.nextjsIssues[0]).toContain("allowedDevOrigins");
      expect(result.nextjsIssues[0]).toContain("api.next-app.localhost");
      expect(result.nextjsAudit?.status).toBe("missing-option");
      expect(result.hasWarnings).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("покрытие настроено → ни warning, ни nextjsIssues", async () => {
    const dir = await nextjsRepo({
      domains: ["next-app.localhost", "api.next-app.localhost"],
      configName: "next.config.ts",
      configText: "export default { allowedDevOrigins: ['next-app.localhost', '**.next-app.localhost'] };",
    });
    try {
      const result = await auditRepository(dir);
      expect(result.nextjsIssues).toEqual([]);
      expect(result.nextjsAudit?.status).toBe("ok");
      expect(result.warnings.some((w) => w.includes("allowedDevOrigins"))).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("без Next.js в package.json → аудит молчит, nextjsIssues пустой массив", async () => {
    const dir = await nextjsRepo({
      domains: ["next-app.localhost"],
      configName: "next.config.ts",
      configText: "export default {};",
    });
    try {
      await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "plain", dependencies: { express: "^5" } }));
      const result = await auditRepository(dir);
      expect(result.nextjsIssues).toEqual([]);
      expect(result.nextjsAudit?.nextjsDetected).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("dev-домены вне зоны .localhost → предупреждение о Next.js не выдаётся", async () => {
    const dir = await nextjsRepo({
      domains: ["dev.example.com"],
      configName: "next.config.ts",
      configText: "export default {};",
    });
    try {
      const result = await auditRepository(dir);
      expect(result.nextjsIssues).toEqual([]);
      expect(result.nextjsAudit?.status).toBe("not-applicable");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("битый package.json не роняет аудит репозитория", async () => {
    const dir = await nextjsRepo({ domains: ["next-app.localhost"] });
    try {
      await fs.writeFile(path.join(dir, "package.json"), "{ не json");
      const result = await auditRepository(dir);
      expect(result.valid).toBe(true);
      expect(result.nextjsIssues).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("handleCheck: текстовый вывод показывает блок предупреждения Next.js", async () => {
    const dir = await nextjsRepo({
      domains: ["next-app.localhost", "api.next-app.localhost"],
      configName: "next.config.js",
      configText: "module.exports = { allowedDevOrigins: ['*.localhost'] };",
    });
    try {
      const logs: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((msg) => logs.push(String(msg)));
      try {
        await handleCheck({ cwd: dir, json: false, noExit: true });
      } finally {
        spy.mockRestore();
      }
      const out = logs.join("\n");
      expect(out).toContain("Next.js");
      expect(out).toContain("allowedDevOrigins");
      expect(out).toContain("**.next-app.localhost");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("handleCheck --json: nextjsAudit и nextjsIssues сериализуются", async () => {
    const dir = await nextjsRepo({
      domains: ["api.next-app.localhost"],
      configName: "next.config.mjs",
      configText: "export default { allowedDevOrigins: originsFromEnv };",
    });
    try {
      const logs: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((msg) => logs.push(String(msg)));
      try {
        await handleCheck({ cwd: dir, json: true, noExit: true });
      } finally {
        spy.mockRestore();
      }
      const parsed = JSON.parse(logs[0]);
      expect(parsed.valid).toBe(true);
      expect(Array.isArray(parsed.nextjsIssues)).toBe(true);
      expect(parsed.nextjsAudit.status).toBe("indeterminate");
      expect(parsed.nextjsAudit.warning).toBeNull();
      expect(parsed.nextjsAudit.hint).toContain("вычисляется динамически");
      // Подсказка (не ложное обвинение) тоже попадает в warnings и nextjsIssues.
      expect(parsed.nextjsIssues.length).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("check: доктрина — ветвления по среде в коде", () => {
  async function doctrineRepo(code: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-doctrine-"));
    await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(validContract, null, 2));
    await fs.writeFile(path.join(dir, ".gitignore"), ".pegas\n.env*\n!.env.example\n");
    await fs.writeFile(path.join(dir, ".env"), "DB_URL=1\nAPP_KEY=1\n", "utf-8");
    await fs.writeFile(path.join(dir, ".env.example"), "DB_URL=\nAPP_KEY=\n", "utf-8");
    await fs.mkdir(path.join(dir, "src"), { recursive: true });
    await fs.writeFile(path.join(dir, "src", "app.ts"), code);
    return dir;
  }

  it("NODE_ENV-ветвление → warning в envBranchIssues, valid остаётся true", async () => {
    const dir = await doctrineRepo(`if (process.env.NODE_ENV === "development") { console.log(1); }\n`);
    try {
      const result = await auditRepository(dir);
      expect(result.valid).toBe(true);
      expect(result.envBranchIssues.length).toBe(1);
      expect(result.envBranchAudit?.status).toBe("found");
      expect(result.envBranchAudit?.issues[0].file).toBe("src/app.ts");
      expect(result.warnings).toEqual(expect.arrayContaining(result.envBranchIssues));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("код без ветвлений → envBranchIssues пуст", async () => {
    const dir = await doctrineRepo(`import { config } from "@netrunner714/pegas/runtime";\nconst v = config("MY_KEY");\n`);
    try {
      const result = await auditRepository(dir);
      expect(result.envBranchIssues).toEqual([]);
      expect(result.envBranchAudit?.status).toBe("ok");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
describe("check: protocol для бинарных образов (issue #16)", () => {
  async function auditWithDb(protocol?: string) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-proto-"));
    const c = JSON.parse(JSON.stringify(validContract));
    c.services.db = {
      runtime: { development: { driver: "docker" } },
      image: { development: "mysql:8" },
      port: { development: 3306 },
      ...(protocol ? { protocol: { development: protocol } } : {}),
    };
    await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(c, null, 2));
    await fs.writeFile(path.join(tmp, ".gitignore"), ".env\n.pegas\n");
    await fs.writeFile(path.join(tmp, ".env"), "DB_URL=postgres://x\nAPP_KEY=secret123\n");
    await fs.writeFile(path.join(tmp, ".env.example"), "DB_URL=\nAPP_KEY=\n");
    const result = await auditRepository(tmp);
    await fs.rm(tmp, { recursive: true, force: true });
    return result;
  }

  it("бинарный образ без protocol — предупреждение, не ошибка", async () => {
    const result = await auditWithDb();
    expect(result.hasErrors).toBe(false);
    expect(result.warnings.some((w) => w.includes("services.db.protocol") && w.includes("mysql"))).toBe(true);
  });

  it("protocol объявлен — предупреждения нет", async () => {
    const result = await auditWithDb("mysql");
    expect(result.warnings.some((w) => w.includes("services.db.protocol"))).toBe(false);
  });
});

describe("check: машинные диагностики (issue #18)", () => {
  it("битый JSON — CONTRACT_PARSE_FAILED", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-diag-json-"));
    try {
      await fs.writeFile(path.join(tmp, "pegas.json"), "{ broken");
      const result = await auditRepository(tmp);
      expect(result.diagnostics[0]).toMatchObject({ code: "CONTRACT_PARSE_FAILED", stage: "contract", path: "pegas.json" });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("нарушение enum — CONTRACT_INVALID с allowedValues и ruleId", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-diag-rule-"));
    try {
      const c = JSON.parse(JSON.stringify(validContract));
      c.services.web.runtime.development.driver = "podman";
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(c));
      await fs.writeFile(path.join(tmp, ".gitignore"), ".env\n.pegas\n");
      await fs.writeFile(path.join(tmp, ".env"), "DB_URL=x\nAPP_KEY=y\n");
      await fs.writeFile(path.join(tmp, ".env.example"), "DB_URL=\nAPP_KEY=\n");
      const result = await auditRepository(tmp);
      const diag = result.diagnostics.find((d) => d.code === "CONTRACT_INVALID");
      expect(diag).toMatchObject({
        stage: "contract",
        ruleId: "contract.runtime.driver",
        allowedValues: ["docker", "bun", "systemd"],
      });
      expect(diag?.path).toContain("runtime.development.driver");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("отсутствующие секреты — SECRETS_INVALID без значений", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-chk-diag-secrets-"));
    try {
      await fs.writeFile(path.join(tmp, "pegas.json"), JSON.stringify(validContract));
      await fs.writeFile(path.join(tmp, ".gitignore"), ".env\n.pegas\n");
      await fs.writeFile(path.join(tmp, ".env"), "DB_URL=super-secret-value\n");
      await fs.writeFile(path.join(tmp, ".env.example"), "DB_URL=\nAPP_KEY=\n");
      const result = await auditRepository(tmp);
      const diag = result.diagnostics.find((d) => d.code === "SECRETS_INVALID");
      expect(diag).toMatchObject({ stage: "secrets" });
      expect(JSON.stringify(result.diagnostics)).not.toContain("super-secret-value");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
