import { describe, it, expect, mock } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import child_process from "node:child_process";
import * as actualDns from "../dns.js";
import * as actualDocker from "../docker.js";

mock.module("../dns.js", () => ({
  ...actualDns,
  validateDomains: async () => ({ valid: true, warnings: [] }),
}));
mock.module("../docker.js", () => ({
  ...actualDocker,
  ensureGatewayContainer: async () => ({ success: true, stdout: "", stderr: "" }),
  stopGatewayIfUnused: async () => ({ success: true, stdout: "", stderr: "" }),
  ensureDockerNetwork: async () => true,
  validateCaddyConfig: async () => ({ success: true, stderr: "" }),
  reloadCaddyConfig: async () => ({ success: true, stderr: "" }),
}));

const { handleDeploy } = await import("./deploy.js");
const { CONTRACT_FILENAME } = await import("../contract.js");

const SECRET = "supersecret-value-42";
const contract = {
  projectName: "resolve-plan",
  scenarios: ["development"],
  gateway: { development: { httpPort: 80, httpsPort: 443 } },
  services: {
    api: {
      runtime: { development: { driver: "docker" } },
      image: { development: "node:24" },
      port: { development: 3000 },
      domains: { development: ["api.localhost"] },
      secrets: ["DATABASE_URL"],
    },
  },
};

const resolvedCompose = {
  services: {
    api: {
      image: "node:24",
      environment: { DATABASE_URL: SECRET, PORT: "3000", PEGAS_SECRETS: "DATABASE_URL" },
    },
  },
  networks: { "pegas-network": { external: true } },
  volumes: { pgdata: { name: "resolve-plan_pgdata" } },
};

async function runDeploy(options: Record<string, unknown>) {
  const tmpProj = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-resolve-"));
  const tmpGateway = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-resolve-gw-"));
  await fs.writeFile(path.join(tmpProj, CONTRACT_FILENAME), JSON.stringify(contract));
  await fs.writeFile(path.join(tmpProj, ".env"), `DATABASE_URL=${SECRET}\n`);
  await fs.writeFile(path.join(tmpProj, ".env.example"), "DATABASE_URL=\n");
  await fs.writeFile(path.join(tmpProj, ".gitignore"), ".env\n");
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    await handleDeploy({ scenario: "development", gatewayDir: tmpGateway, noExit: true, cwd: tmpProj, ...options });
  } finally {
    console.log = origLog;
    await fs.rm(tmpProj, { recursive: true, force: true });
    await fs.rm(tmpGateway, { recursive: true, force: true });
  }
  return { json: JSON.parse(logs.find((line) => line.startsWith("{")) ?? "{}"), logs };
}

describe("pegas deploy --dry-run --resolve (issue #20)", () => {
  it("возвращает маршруты, порты, тома, секреты и отредактированный Compose", async () => {
    const originalSpawnSync = child_process.spawnSync;
    (child_process as any).spawnSync = (_cmd: string, args: string[]) => {
      if (args.includes("config") && args.includes("--format")) {
        return { status: 0, stdout: JSON.stringify(resolvedCompose), stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    try {
      const { json, logs } = await runDeploy({ dryRun: true, resolve: true, json: true });
      expect(json.status).toBe("valid");
      expect(json.deployability).toBe("not_fully_verified");

      // routes: домен -> scoped upstream через шлюз
      expect(json.routes).toHaveLength(1);
      expect(json.routes[0].domain).toBe("api.localhost");
      expect(json.routes[0].upstream).toMatch(/-development-api:3000$/);
      expect(json.routes[0].tls).toBe("gateway");

      // secrets: только имена и факт наличия
      expect(json.secrets).toEqual([{ service: "api", name: "DATABASE_URL", present: true }]);
      // compose: нормализованные списки + config
      expect(json.compose.services).toEqual(["api"]);
      expect(json.compose.networks).toEqual(["pegas-network"]);
      expect(json.compose.volumes).toEqual(["pgdata"]);
      expect(json.compose.config.services.api.environment.DATABASE_URL).toBe("***");
      // значение секрета не утекло ни в JSON, ни в текст
      expect(JSON.stringify(json)).not.toContain(SECRET);
      expect(logs.join("\n")).not.toContain(SECRET);
    } finally {
      (child_process as any).spawnSync = originalSpawnSync;
    }
  });

  it("без --dry-run флаг --resolve отклоняется", async () => {
    const { json } = await runDeploy({ resolve: true, json: true });
    expect(json.error).toContain("--resolve requires --dry-run");
  });
});