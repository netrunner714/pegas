import { describe, it, expect, mock } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import child_process from "node:child_process";
import * as actualDns from "../dns.js";
import * as actualDocker from "../docker.js";

// Герметичный dry-run: DNS и docker compose config подменены — тест не ходит в сеть.
mock.module("../dns.js", () => ({
  ...actualDns,
  validateDomains: async () => ({
    valid: false,
    warnings: ["⚠️  DNS Warning: 'api.example.com' resolves to 1.2.3.4, but this server's public IP is 203.0.113.7."],
    serverIp: "203.0.113.7",
  }),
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

function contract() {
  return {
    projectName: "dryrun-matrix",
    scenarios: ["development", "production"],
    gateway: {
      development: { httpPort: 80, httpsPort: 443 },
      production: { httpPort: 80, httpsPort: 443, acmeEmail: "ops@example.com" },
    },
    services: {
      api: {
        runtime: { development: { driver: "docker" }, production: { driver: "docker" } },
        image: { development: "node:24", production: "node:24" },
        port: { development: 3000, production: 3000 },
        domains: { development: ["api.localhost"], production: ["api.example.com"] },
      },
    },
  };
}

describe("pegas deploy --dry-run: матрица проверок (issue #22)", () => {
  it("отличает структурную валидность от подтверждённой готовности к запуску", async () => {
    const tmpProj = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-matrix-"));
    const tmpGateway = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-matrix-gw-"));
    const originalSpawnSync = child_process.spawnSync;
    (child_process as any).spawnSync = () => ({ status: 0, stdout: "", stderr: "" });
    try {
      await fs.writeFile(path.join(tmpProj, CONTRACT_FILENAME), JSON.stringify(contract(), null, 2));
      await fs.writeFile(path.join(tmpProj, ".env.example"), "\n");
      await fs.writeFile(path.join(tmpProj, ".gitignore"), ".env\n");

      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
      try {
        await handleDeploy({
          scenario: "production",
          gatewayDir: tmpGateway,
          dryRun: true,
          json: true,
          noExit: true,
          cwd: tmpProj,
          serverIp: "203.0.113.7",
        });
      } finally {
        console.log = origLog;
      }

      const json = JSON.parse(logs.find((line) => line.startsWith("{")) ?? "{}");
      expect(json.status).toBe("valid");
      expect(json.deployability).toBe("not_fully_verified");
      expect(json.checks.contract).toBe("passed");
      expect(json.checks.secrets).toBe("passed");
      expect(json.checks.dns).toBe("warning");
      expect(json.checks.composeConfig).toBe("passed");
      expect(json.checks.imageAvailability).toBe("not_checked");
      expect(json.checks.build).toBe("not_checked");
      expect(json.checks.hostPortConflicts).toBe("not_checked");
      expect(json.checks.runtimeReadiness).toBe("not_checked");
      expect(json.warnings.length).toBe(1);
      expect(JSON.stringify(json)).not.toContain('"dns":"passed"');
      // read-only: каталог шлюза не тронут
      expect(await fs.readdir(tmpGateway)).toEqual([]);
    } finally {
      (child_process as any).spawnSync = originalSpawnSync;
      await fs.rm(tmpProj, { recursive: true, force: true });
      await fs.rm(tmpGateway, { recursive: true, force: true });
    }
  });
});
