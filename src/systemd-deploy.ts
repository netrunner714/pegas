import { readdir, access } from "node:fs/promises";
import { constants } from "node:fs";
import childProcess from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { PegasContract } from "./types.js";
import { prepareHostEnvironment } from "./host-environment.js";
import { deployOrder } from "./deploy-order.js";
import { getSystemdStatus, systemdUnitName, unitPrefix } from "./systemd-info.js";
import { prepareSystemdPlan, installSystemdUnit, removeSystemdUnit, type SystemdPlan } from "./systemd.js";

export async function managedUnits(id: string, scenario?: string, directory = "/etc/systemd/system") {
  const prefix = unitPrefix(id, scenario);
  try {
    return (await readdir(directory)).filter(name => name.startsWith(prefix) && /^[a-zA-Z0-9_-]+-[a-f0-9]{16}\.service$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

interface NativeService {
  name: string;
  unit: string;
  plan: SystemdPlan;
  env: Record<string, string>;
  health?: string;
}

export async function prepareNativeServices(contract: PegasContract, scenario: string, root: string, id: string, secrets: Record<string, string>) {
  const services = new Map<string, NativeService>();
  const order = deployOrder(contract.services, scenario);
  for (const name of order) {
    const svc = contract.services[name];
    if (svc.runtime[scenario].driver !== "systemd") continue;
    const plan = await prepareSystemdPlan(root, svc.systemd![scenario]!);
    plan.after = Object.keys(svc.dependsOn?.[scenario] ?? {}).map(dep => services.get(dep)?.unit).filter((unit): unit is string => !!unit);
    const values = prepareHostEnvironment(contract, scenario, name, id, {}, new Map(Object.entries(secrets)));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value === undefined || /[\0\r\n]/.test(value)) throw new Error(`Invalid environment entry for ${name}`);
      env[key] = value;
    }
    const health = svc.healthcheck?.[scenario];
    services.set(name, { name, plan, env, unit: systemdUnitName(id, scenario, name), health: typeof health === "string" ? health : undefined });
  }
  const active = new Set([...services.values()].map(item => item.unit));
  const obsolete = (await managedUnits(id, scenario)).filter(unit => !active.has(unit));
  const summary = [...services.values()].map(({name, unit, plan, health}) => ({
    name, unit, user: plan.user, executable: plan.executable, cwd: plan.cwd, restart: plan.restart,
    preStart: Boolean(plan.preStart), readiness: health ? "http" : "active", dependsOn: contract.services[name].dependsOn?.[scenario] ?? {},
  }));
  return { order, services, obsolete, summary };
}

export async function checkNativeHost(services: Iterable<NativeService>) {
  const control = childProcess.spawnSync("systemctl", ["show", "--property=Version"], { stdio: "ignore", timeout: 5000 });
  if (control.status !== 0) throw new Error("systemd manager is unavailable");
  if (process.getuid?.() !== 0) throw new Error("System unit deployment requires root privileges");
  await access("/etc/systemd/system", constants.W_OK);
  for (const { plan } of services) {
    if (childProcess.spawnSync("id", ["-u", "--", plan.user], { stdio: "ignore" }).status !== 0) {
      throw new Error(`Unknown systemd user: ${plan.user}`);
    }
  }
}

export async function waitForNative(service: NativeService, timeoutMs = 30000, status = getSystemdStatus, request = fetch) {
  const deadline = Date.now() + timeoutMs;
  let activeSince: number | undefined;
  do {
    const { active, sub } = status(service.unit);
    if (active === "failed") throw new Error(`Unit failed: ${service.unit}`);
    if (active === "active" && sub === "running") {
      activeSince ??= Date.now();
      if (!service.health && Date.now() - activeSince >= 500) return;
      if (service.health) {
        const response = await request(service.health, {
          redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(1500, deadline - Date.now()))),
        }).catch(() => undefined);
        await response?.body?.cancel();
        if (response?.ok) return;
      }
    } else activeSince = undefined;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Readiness timeout: ${service.unit}`);
}

export async function applyMixedDeployment(
  prepared: Awaited<ReturnType<typeof prepareNativeServices>>,
  startDocker: (name: string) => Promise<void>,
  timeoutMs?: number,
  ops = { installSystemdUnit, removeSystemdUnit, waitForNative },
) {
  for (const unit of prepared.obsolete) await ops.removeSystemdUnit(unit);
  for (const name of prepared.order) {
    const service = prepared.services.get(name);
    if (!service) await startDocker(name);
    else await ops.installSystemdUnit(service.unit, service.plan, service.env, () => ops.waitForNative(service, timeoutMs));
  }
}

/** Stop only containers previously owned by the exact project, scenario and migrated service. */
export function previousContainersByService(id: string, scenario: string, services: Iterable<string>) {
  const found = new Map<string, string[]>();
  for (const name of services) {
    const result = childProcess.spawnSync("docker", ["ps", "-aq", "--no-trunc",
      "--filter", `label=pegas.project=${id}`, "--filter", `label=pegas.scenario=${scenario}`,
      "--filter", `label=pegas.service=${name}`], { encoding: "utf8", timeout: 10000 });
    if ((result.error as NodeJS.ErrnoException)?.code === "ENOENT") return found;
    if (result.status !== 0) throw new Error("Cannot check previous Docker instances before driver change");
    const ids: string[] = [];
    for (const value of result.stdout.trim().split(/\s+/).filter(Boolean)) {
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid Docker container identifier");
      ids.push(value);
    }
    if (ids.length) found.set(name, ids);
  }
  return found;
}

export function previousContainers(id: string, scenario: string, services: Iterable<string>) {
  return [...new Set([...previousContainersByService(id, scenario, services).values()].flat())];
}

function dockerAction(action: string, ids: string[]) {
  if (ids.length === 0) return;
  if (childProcess.spawnSync("docker", [action, ...ids], { stdio: "ignore" }).status !== 0)
    throw new Error(`Cannot ${action} previous Docker instances`);
}

/** Old containers stop before the unit starts because both own the same service identity. */
export function stopContainers(ids: string[]) { dockerAction("stop", ids); }
export function startContainers(ids: string[]) { dockerAction("start", ids); }
export function removeContainers(ids: string[]) { dockerAction("rm", ids); }

export function retireContainers(ids: string[]) {
  stopContainers(ids);
  removeContainers(ids);
}
