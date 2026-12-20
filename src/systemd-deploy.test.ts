import { expect, it } from "bun:test";
import { applyMixedDeployment, prepareNativeServices, waitForNative } from "./systemd-deploy.js";
import { deployOrder } from "./deploy-order.js";
import { createRuntimeCompose } from "./runtime-compose.js";
import type { PegasContract, ServiceContract } from "./types.js";

function fixture(): PegasContract {
  const native: ServiceContract = {
    runtime: { production: { driver: "systemd" } },
    systemd: { production: { executable: "/bin/sh", user: "nobody", restart: "on-failure", stopTimeoutSec: 10 } },
  };
  return {
    projectName: "mixed", scenarios: ["production"],
    gateway: { production: { httpPort: 80, httpsPort: 443, acmeEmail: "ops@example.org" } },
    services: {
      worker: { ...native, dependsOn: { production: { api: { condition: "service_healthy" } } } },
      api: { ...native, healthcheck: { production: "http://127.0.0.1/healthz" }, secrets: ["DB"],
        dependsOn: { production: { db: { condition: "service_started" } } } },
      db: { runtime: { production: { driver: "docker" } }, image: { production: "postgres:18" } },
    },
  };
}

it("plans mixed dependencies without exposing secrets or putting host units in Compose", async () => {
  const contract = fixture();
  const result = await prepareNativeServices(contract, "production", "/", "example", { DB: "fixture-value" });
  expect(result.order).toEqual(["db", "api", "worker"]);
  expect(JSON.stringify(result.summary)).not.toContain("fixture-value");
  expect(result.services.get("worker")!.env.DB).toBeUndefined();
  expect(result.services.get("worker")!.plan.after).toEqual([result.services.get("api")!.unit]);
  contract.services.web = { runtime: { production: { driver: "docker" } }, image: { production: "nginx" }, dependsOn: { production: { api: { condition: "service_started" } } } };
  const manifest = createRuntimeCompose(contract, { projectRoot: "/", projectId: "example", environment: "production" }).manifest;
  expect(Object.keys(manifest.services)).toEqual(["db", "web"]);
  expect(manifest.services.web.depends_on).not.toHaveProperty("api");
  contract.services.db.dependsOn = { production: { worker: { condition: "service_started" } } };
  expect(() => deployOrder(contract.services, "production")).toThrow("cycle");
});

it("blocks the worker on failed API readiness and reconciles stale units first", async () => {
  const result = await prepareNativeServices(fixture(), "production", "/", "example", { DB: "fixture" });
  result.obsolete.push("stale");
  const calls: string[] = [];
  let healthy = false;
  const deploy = () => applyMixedDeployment(result, async name => { calls.push(name); }, 1000, {
    async removeSystemdUnit(unit) { calls.push(unit); },
    async installSystemdUnit(_unit, _plan, _env, ready) { await ready(); },
    async waitForNative(service) {
      calls.push(service.name);
      if (service.health) await waitForNative(service, 50, () => ({ active: "active", sub: "running", enabled: "enabled" }),
        async () => new Response(null, {status: healthy ? 200 : 503}));
    },
  });
  await expect(deploy()).rejects.toThrow("Readiness timeout");
  expect(calls).toEqual(["stale", "db", "api"]);
  healthy = true;
  calls.length = 0;
  await deploy();
  expect(calls).toEqual(["stale", "db", "api", "worker"]);
});
