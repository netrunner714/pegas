import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import child_process from "node:child_process";
import { createRuntimeCompose } from "./runtime-compose.js";
import { getProjectRuntimeId } from "./contract.js";
import { composeProjectName, containerName, projectNetworkName } from "./naming.js";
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

describe.skipIf(!available)("issue #7: пересборка при изменении build context (иначе выйти из deploy)", () => {
  it("изменение исходника меняет образ, который видит контейнер", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pegas-rebuild-"));
    const scenario = "development";
    const projectName = "rebuild-it";
    const runtimeId = getProjectRuntimeId(dir, projectName);
    const composeProject = composeProjectName({ projectName, scenario, runtimeId });
    const container = containerName({ projectName, scenario, service: "web", runtimeId });
    const projectNetwork = projectNetworkName({ runtimeId, scenario });
    const createdNetworks: string[] = [];

    const ensureNetwork = (name: string) => {
      const inspect = child_process.spawnSync("docker", ["network", "inspect", name], { encoding: "utf-8" });
      if (inspect.status !== 0) {
        const created = child_process.spawnSync("docker", ["network", "create", name], { encoding: "utf-8" });
        if (created.status !== 0) throw new Error(created.stderr || "docker network create failed");
        createdNetworks.push(name);
      }
    };

    const contract: PegasContract = {
      projectName,
      scenarios: ["development"],
      gateway: { development: { httpPort: 80, httpsPort: 443 } },
      services: {
        web: {
          runtime: { development: { driver: "docker" } },
          build: { development: { context: "." } },
          port: { development: 3000 },
        },
      },
    } as unknown as PegasContract;

    const up = () => {
      const generated = createRuntimeCompose(contract, { projectRoot: dir, projectId: runtimeId, environment: scenario });
      const result = child_process.spawnSync(
        "docker",
        ["compose", "--project-name", generated.composeProject, "--project-directory", dir, "-f", "-", "up", "-d", "--build"],
        { input: generated.content, encoding: "utf-8", timeout: 120_000 }
      );
      if (result.status !== 0) throw new Error(result.stderr || "docker compose up failed");
      const image = child_process.execFileSync("docker", ["inspect", "--format", "{{.Image}}", container], { encoding: "utf-8" }).trim();
      const file = child_process.execFileSync("docker", ["exec", container, "cat", "/app.txt"], { encoding: "utf-8" }).trim();
      return { image, file };
    };

    try {
      fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM busybox:1.36\nCOPY app.txt /app.txt\nCMD [\"sleep\", \"600\"]\n");
      fs.writeFileSync(path.join(dir, "app.txt"), "one\n");
      ensureNetwork("pegas-network");
      ensureNetwork(projectNetwork);

      const first = up();
      expect(first.file).toBe("one");

      fs.writeFileSync(path.join(dir, "app.txt"), "two\n");
      const second = up();
      expect(second.image).not.toBe(first.image);
      expect(second.file).toBe("two");
    } finally {
      child_process.spawnSync("docker", ["rm", "-f", container], { encoding: "utf-8" });
      for (const network of createdNetworks.reverse()) {
        child_process.spawnSync("docker", ["network", "rm", network], { encoding: "utf-8" });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
