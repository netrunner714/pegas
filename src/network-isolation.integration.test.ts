import { describe, it, expect } from "bun:test";
import child_process from "node:child_process";
import { connectContainerToNetwork } from "./docker.js";

function dockerAvailable(): boolean {
  try {
    child_process.execFileSync("docker", ["info"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const available = dockerAvailable();
const suffix = String(process.pid);

function run(args: string[], timeout = 60_000) {
  return child_process.spawnSync("docker", args, { encoding: "utf-8", timeout });
}

describe.skipIf(!available)("issue #10: изоляция сетей проектов (Docker)", () => {
  it("разные сети недостижимы, явное подключение открывает доступ", async () => {
    const netA = `pegas-it-a-${suffix}`;
    const netB = `pegas-it-b-${suffix}`;
    const boxA = `pegas-it-box-a-${suffix}`;
    const boxB = `pegas-it-box-b-${suffix}`;
    const boxA2 = `pegas-it-box-a2-${suffix}`;

    const cleanup = () => {
      for (const name of [boxA, boxB, boxA2]) run(["rm", "-f", name]);
      for (const net of [netA, netB]) run(["network", "rm", net]);
    };

    try {
      cleanup();
      expect(run(["network", "create", netA]).status).toBe(0);
      expect(run(["network", "create", netB]).status).toBe(0);

      const startServer = (name: string, net: string, body: string) =>
        run([
          "run", "-d", "--name", name, "--network", net, "busybox:1.36",
          "sh", "-c", `echo ${body} > /tmp/index.html; httpd -f -p 8080 -h /tmp`,
        ]);
      expect(startServer(boxA, netA, "alpha").status).toBe(0);
      expect(startServer(boxA2, netA, "alpha-two").status).toBe(0);
      expect(startServer(boxB, netB, "beta").status).toBe(0);

      // Один проект: контейнеры в одной сети видят друг друга по имени.
      const same = run(["exec", boxA, "wget", "-qO-", "--timeout=3", `http://${boxA2}:8080`]);
      expect(same.status).toBe(0);
      expect(String(same.stdout)).toContain("alpha-two");

      // Разные проекты: сети изолированы, имя не резолвится и порт недостижим.
      const cross = run(["exec", boxA, "wget", "-qO-", "--timeout=3", `http://${boxB}:8080`]);
      expect(cross.status).not.toBe(0);

      // Механизм шлюза: явное подключение к сети проекта открывает доступ.
      const attached = await connectContainerToNetwork(boxA, netB, "pegas-gateway-it");
      expect(attached.success).toBe(true);
      const afterAttach = run(["exec", boxB, "wget", "-qO-", "--timeout=3", `http://${boxA}:8080`]);
      expect(afterAttach.status).toBe(0);

      // Повторное подключение идемпотентно.
      const again = await connectContainerToNetwork(boxA, netB, "pegas-gateway-it");
      expect(again.success).toBe(true);
    } finally {
      cleanup();
    }
  }, 180_000);
});
