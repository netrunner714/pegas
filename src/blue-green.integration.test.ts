import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import child_process from "node:child_process";
import { deployBlueGreenService } from "./commands/deploy.js";
import { getProjectRuntimeId } from "./contract.js";
import { projectNetworkName } from "./naming.js";
import type { PegasContract } from "./types.js";

function dockerAvailable(): boolean {
  try {
    child_process.execFileSync("docker", ["info"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const available = dockerAvailable();

function docker(args: string[], timeout = 120_000) {
  return child_process.spawnSync("docker", args, { encoding: "utf-8", timeout });
}

describe.skipIf(!available)("issue #8: blue-green переключение (Docker)", () => {
  it("новый слот принимает alias только после readiness, старый удаляется", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pegas-bg-"));
    const projectName = "bg-it";
    const scenario = "development";
    const runtimeId = getProjectRuntimeId(dir, projectName);
    const projectNetwork = projectNetworkName({ runtimeId, scenario });
    const webBlue = `pegas-bg-it-web-blue-${scenario}-${runtimeId}`;
    const webGreen = `pegas-bg-it-web-green-${scenario}-${runtimeId}`;

    const baseContract: PegasContract = {
      projectName,
      scenarios: [scenario],
      gateway: { [scenario]: { httpPort: 80, httpsPort: 443 } },
      services: {
        web: {
          runtime: { [scenario]: { driver: "docker" } },
          image: { [scenario]: "busybox:1.36" },
          command: { [scenario]: ["sh", "-c", "echo v1 > /tmp/index.html; httpd -f -p 3000 -h /tmp"] },
          port: { [scenario]: 3000 },
          domains: { [scenario]: ["web.bg.localhost"] },
          strategy: { [scenario]: "blue-green" },
        },
      },
    } as unknown as PegasContract;

    const clientName = `pegas-bg-client-${runtimeId}`;
    const createdPegasNetwork = docker(["network", "inspect", "pegas-network"]).status !== 0;
    const cleanup = () => {
      docker(["rm", "-f", clientName]);
      docker(["rm", "-f", webBlue]);
      docker(["rm", "-f", webGreen]);
      docker(["network", "rm", projectNetwork]);
      if (createdPegasNetwork) docker(["network", "rm", "pegas-network"]);
    };

    try {
      cleanup();
      docker(["network", "create", "pegas-network"]);

      process.env.PEGAS_ENV = scenario;
      process.env.PEGAS_BLUE_GREEN_DRAIN_MS = "0";
      const deploy = async (version: string) => {
        (baseContract.services.web.command as any)[scenario] = [
          "sh", "-c", `echo ${version} > /tmp/index.html; httpd -f -p 3000 -h /tmp`,
        ];
        await deployBlueGreenService({
          contract: baseContract,
          projectRoot: dir,
          projectName,
          runtimeId,
          scenario,
          serviceName: "web",
          deployEnv: process.env,
          secretValues: {},
        });
      };

      await deploy("v1");
      expect(docker(["inspect", webBlue]).status).toBe(0);

      // Клиент в сети проекта видит канонический alias и первую версию.
      const client = (args: string[]) =>
        docker(["run", "--rm", "--network", projectNetwork, "busybox:1.36", ...args]);
      const first = client(["wget", "-qO-", "http://web:3000"]);
      expect(first.status).toBe(0);
      expect(String(first.stdout)).toContain("v1");

      // Непрерывный клиент в сети проекта: во время переключения не должно
      // быть ни одного неуспешного запроса (issue #8, критерий приёмки).
      const clientStart = docker([
        "run", "-d", "--name", clientName, "--network", projectNetwork, "busybox:1.36",
        "sh", "-c", "while true; do wget -qO- http://web:3000 >/dev/null 2>&1 || echo FAIL; sleep 1; done",
      ]);
      expect(clientStart.status).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 2000));

      await deploy("v2");
      expect(docker(["inspect", webBlue]).status).not.toBe(0);
      expect(docker(["inspect", webGreen]).status).toBe(0);
      const slot = docker(["inspect", "--format", "{{index .Config.Labels \"pegas.slot\"}}", webGreen]);
      expect(String(slot.stdout).trim()).toBe("green");

      const second = client(["wget", "-qO-", "http://web:3000"]);
      expect(second.status).toBe(0);
      expect(String(second.stdout)).toContain("v2");

      docker(["stop", clientName]);
      const clientLogs = String(docker(["logs", clientName]).stdout ?? "");
      expect(clientLogs).not.toContain("FAIL");
    } finally {
      cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});