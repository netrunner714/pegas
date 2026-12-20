import { applyMixedDeployment, checkNativeHost, prepareNativeServices, previousContainersByService, removeContainers, startContainers, stopContainers } from "../systemd-deploy.js";
import { getSystemdStatus } from "../systemd-info.js";
import { gatewayReport } from "../gateway-report.js";
import fs from "node:fs/promises";
import path from "node:path";
import child_process from "node:child_process";
import { findProjectRoot, findGatewayDir, getProjectRouteFilePath, getConfDir } from "../gateway.js";
import { CONTRACT_FILENAME, normalizeDomain, getEnvironmentDomains, getProjectRuntimeId, validatePegasContract } from "../contract.js";
import { PegasContract } from "../types.js";
import { projectNetworkName, containerName } from "../naming.js";
import { parseCaddyProjectFile } from "./status.js";
import { validateDomains } from "../dns.js";
import { runRuntimeCompose } from "../runtime.js";
import { createRuntimeCompose } from "../runtime-compose.js";
import {
  ensureGatewayContainer,
  stopGatewayIfUnused,
  ensureDockerNetwork,
  connectContainerToNetwork,
  attachContainerWithAliases,
  reconnectContainerWithAliases,
} from "../docker.js";
import { withRuntimeLock } from "../runtime-lock.js";
import {
  DIAGNOSTIC_CODES,
  contractDiagnostics,
  diagnosticsFromErrors,
  type PegasDiagnostic,
} from "../diagnostics.js";

/** Аргументы compose up для деплоя: --build обязателен — исходники меняются чаще контракта. */
export const DEPLOY_COMPOSE_ARGS = ["up", "-d", "--build", "--remove-orphans"] as const;
import { parseEnvContent, verifySecrets } from "../secrets.js";
import {
  classifySharedImage,
  sharedPoolName,
  createSharedInfraDeps,
  ensureSharedPool,
  provisionSharedTenant,
  sharedPoolKey,
  waitForSharedPoolReady,
  type SharedInfraDeps,
} from "../shared-infra.js";

/** issue #18: JSON-ошибка + машинные диагностики единого формата. */
function emitDeployError(
  message: string,
  diagnostics: PegasDiagnostic[],
  extra: Record<string, unknown> = {}
): void {
  console.log(JSON.stringify({ error: message, diagnostics, ...extra }));
}

export interface DeployOptions {
  scenario?: string;
  /**
   * Рид-онли валидация сценария без мутаций Docker: контракт → секреты → DNS
   * (не-strict) → генерация манифеста → `docker compose config -q` → план
   * (сервисы, маршруты). Контейнеры не создаются, маршруты не пишутся.
   */
  dryRun?: boolean;
  /** Расширенный безопасный план (только вместе с dryRun), issue #20. */
  resolve?: boolean;
  gatewayDir?: string;
  skipUp?: boolean;
  skipReadiness?: boolean;
  readinessTimeoutMs?: number;
  gracePeriodMs?: number;
  strictDns?: boolean;
  skipDnsCheck?: boolean;
  serverIp?: string;
  json?: boolean;
  cwd?: string;
  noExit?: boolean;
}

export interface ReadinessResult {
  ready: boolean;
  service: string;
  reason?: string;
  containerId?: string;
}

/**
 * Polls container status until running and healthy, preventing 502 Bad Gateway
 * errors during deployments before Caddy routes traffic to the container.
 */
export async function waitForContainerReadiness(
  projectRoot: string,
  serviceName: string,
  options: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    gracePeriodMs?: number;
    requireHealth?: boolean;
    composeFile?: string;
    projectId?: string;
    environment?: string;
  } = {}
): Promise<ReadinessResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const defaultGrace = process.env.PEGAS_DEPLOY_GRACE_MS !== undefined
    ? parseInt(process.env.PEGAS_DEPLOY_GRACE_MS, 10)
    : 3000;
  const gracePeriodMs = options.gracePeriodMs ?? defaultGrace;

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let containerId = "";
    try {
      const dockerArgs = options.projectId
        ? ["ps", "-q", "--filter", `label=pegas.project=${options.projectId}`, "--filter", `label=pegas.scenario=${options.environment || "development"}`, "--filter", `label=pegas.service=${serviceName}`]
        : [
            "compose",
            ...(options.composeFile
              ? ["--project-directory", projectRoot, "-f", options.composeFile]
              : []),
            "ps", "-q", serviceName,
          ];

      const psRes = child_process.execFileSync(
        "docker",
        dockerArgs,
        { cwd: projectRoot, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 3000 }
      );
      containerId = psRes.trim().split("\n")[0]?.trim();
    } catch {}

    if (!containerId) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    try {
      const inspectRes = child_process.execFileSync(
        "docker",
        ["inspect", containerId],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
      );
      const inspectData = JSON.parse(inspectRes);
      if (Array.isArray(inspectData) && inspectData.length > 0) {
        const state = inspectData[0].State;
        if (state) {
          const status = state.Status?.toLowerCase();

          if (status === "exited" || status === "dead") {
            return {
              ready: false,
              service: serviceName,
              containerId,
              reason: `Container exited unexpectedly (exit code ${state.ExitCode})`,
            };
          }

          if (status === "running") {
            if (state.Health) {
              const healthStatus = state.Health.Status?.toLowerCase();
              if (healthStatus === "healthy") {
                return { ready: true, service: serviceName, containerId };
              }
              if (healthStatus === "unhealthy") {
                return {
                  ready: false,
                  service: serviceName,
                  containerId,
                  reason: `Container healthcheck failed: status is '${state.Health.Status}'`,
                };
              }
            } else {
              if (options.requireHealth) return { ready: false, service: serviceName, containerId, reason: "Missing Docker healthcheck" };
              if (gracePeriodMs > 0) {
                await new Promise((r) => setTimeout(r, gracePeriodMs));
              }
              return { ready: true, service: serviceName, containerId };
            }
          }
        }
      }
    } catch {}

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  return {
    ready: false,
    service: serviceName,
    reason: `Timed out waiting for service '${serviceName}' to become ready after ${timeoutMs / 1000}s`,
  };
}


/** issue #20: вырезает значения секретов из произвольной структуры (Compose config). */
function redactSecretValues(
  value: unknown,
  secretValues: string[],
  secretNames: Set<string>
): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const secret of secretValues) out = out.split(secret).join("***");
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactSecretValues(item, secretValues, secretNames));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = secretNames.has(key) ? "***" : redactSecretValues(item, secretValues, secretNames);
    }
    return result;
  }
  return value;
}

/**
 * issue #20: полный безопасный план деплоя для агента. Маршруты, порты и тома
 * берутся из контракта и манифеста; значения секретов в Compose вырезаются.
 */
function buildDeploymentPlan(args: {
  contract: PegasContract;
  scenario: string;
  runtimeId: string;
  dockerServices: string[];
  hostServices: string[];
  manifest: Record<string, any>;
  secretValues: Record<string, string>;
  resolvedCompose: Record<string, any>;
}): Record<string, unknown> {
  const { contract, scenario, runtimeId, dockerServices, hostServices, manifest, secretValues, resolvedCompose } = args;

  const routes: Array<{ domain: string; upstream: string; tls: string }> = [];
  const seenDomains = new Set<string>();
  for (const [name, svc] of Object.entries(contract.services ?? {})) {
    const domains = getEnvironmentDomains(svc, scenario).map(normalizeDomain).filter(Boolean);
    if (domains.length === 0) continue;
    const port = svc.port?.[scenario];
    if (typeof port !== "number") continue;
    const driver = svc.runtime?.[scenario]?.driver ?? "docker";
    const profile = svc.scope?.[scenario] === "shared" ? classifySharedImage(svc.image?.[scenario]) : null;
    const upstream = driver !== "docker"
      ? `host.docker.internal:${port}`
      : profile
        ? `${sharedPoolName(profile, scenario)}:${port}`
        : `${runtimeId}-${scenario}-${name}:${port}`;
    for (const domain of domains) {
      if (domain === "yourdomain.com" || seenDomains.has(domain)) continue;
      seenDomains.add(domain);
      routes.push({ domain, upstream, tls: "gateway" });
    }
  }

  const publishedPorts: string[] = [];
  const images: Record<string, string> = {};
  for (const [name, svc] of Object.entries(contract.services ?? {})) {
    for (const mapping of svc.ports?.[scenario] ?? []) publishedPorts.push(`${name}: ${mapping}`);
  }
  for (const [name, svcDef] of Object.entries<any>(manifest.services ?? {})) {
    if (typeof svcDef?.image === "string") images[name] = svcDef.image;
  }

  const secretNames = new Set<string>(
    Object.values(contract.services ?? {}).flatMap((svc: any) => (svc.secrets ?? []) as string[])
  );
  const secretList = Object.entries(contract.services ?? {}).flatMap(([service, svc]: any) =>
    ((svc.secrets ?? []) as string[]).map((name) => ({ service, name, present: Boolean(secretValues[name]) }))
  );
  const secretValueList = Object.values(secretValues).filter((value) => value.length > 0).sort((a, b) => b.length - a.length);

  return {
    services: {
      docker: dockerServices,
      host: hostServices,
      publishedPorts,
      volumes: Object.keys(manifest.volumes ?? {}),
      images,
    },
    routes,
    secrets: secretList,
    compose: {
      services: Object.keys(resolvedCompose.services ?? {}),
      networks: Object.keys(resolvedCompose.networks ?? {}),
      volumes: Object.keys(resolvedCompose.volumes ?? {}),
      config: redactSecretValues(resolvedCompose, secretValueList, secretNames),
    },
  };
}

export function resolveScopedUpstream(upstream: string, projectName: string): string {
  const parts = upstream.split(":");
  const host = parts[0];
  const port = parts[1] || "3000";

  if (!host) return upstream;
  if (host.startsWith(`${projectName}-`)) return upstream;
  if (host === "localhost" || host === "127.0.0.1" || /^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return upstream;
  return `${projectName}-${host}:${port}`;
}

/**
 * Разделяемые пулы сценария (issue #29): поднимает инстансы и готовит арендаторов
 * до compose up, чтобы pegas:// в манифесте уже указывал на живой пул.
 * Идемпотентно; секреты читаются из .env в память и никуда не записываются.
 */
async function ensureSharedPoolsForDeploy(args: {
  contract: PegasContract;
  projectRoot: string;
  projectName: string;
  runtimeId: string;
  env: string;
  deps?: SharedInfraDeps;
}): Promise<void> {
  const { contract, projectRoot, projectName, runtimeId, env } = args;
  const deps = args.deps ?? createSharedInfraDeps();
  const sharedServices = Object.entries(contract.services ?? {}).filter(
    ([, svc]) => svc.scope?.[env] === "shared"
  );
  if (sharedServices.length === 0) return;
  let envValues = new Map<string, string>();
  try {
    envValues = parseEnvContent(await fs.readFile(path.join(projectRoot, ".env"), "utf-8"));
  } catch {}
  for (const [serviceName, svc] of sharedServices) {
    const tenant = svc.shared?.[env];
    if (!tenant) throw new Error(`services.${serviceName}: scope: "shared" требует shared в сценарии "${env}".`);
    const profile = classifySharedImage(svc.image?.[env]);
    if (!profile) throw new Error(`services.${serviceName}: образ не является поддерживаемой разделяемой инфраструктурой.`);
    const port = svc.port?.[env];
    const ensured = await ensureSharedPool(deps, {
      profile,
      scenario: env,
      publishHostPort: env === "development",
      ...(typeof port === "number" ? { hostPort: port, port } : {}),
    });
    if (ensured.created) await waitForSharedPoolReady(deps, profile, env);
    // issue #10: пул доступен только сетям арендаторов, а не всей машине.
    const poolNetwork = await connectContainerToNetwork(
      ensured.containerName,
      projectNetworkName({ runtimeId, scenario: env }),
      sharedPoolName(profile, env)
    );
    if (!poolNetwork.success) {
      throw new Error(`Не удалось подключить разделяемый пул ${ensured.containerName} к сети проекта: ${poolNetwork.stderr || poolNetwork.stdout}`);
    }
    const secretValue = tenant.secret ? envValues.get(tenant.secret) : undefined;
    await provisionSharedTenant(
      deps,
      sharedPoolKey(profile, env),
      profile,
      env,
      { project: runtimeId, projectName, scenario: env, service: serviceName, name: tenant.name },
      tenant,
      secretValue
    );
  }
}


function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SlotContainer {
  name: string;
  slot: string;
  state: string;
}

/** Контейнеры сервиса с меткой слота (issue #8). */
function listSlotContainers(runtimeId: string, scenario: string, service: string): SlotContainer[] {
  try {
    const output = child_process.execFileSync(
      "docker",
      [
        "ps", "-a",
        "--filter", `label=pegas.project=${runtimeId}`,
        "--filter", `label=pegas.scenario=${scenario}`,
        "--filter", `label=pegas.service=${service}`,
        "--format", '{{.Names}}\t{{.Label "pegas.slot"}}\t{{.State}}',
      ],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, slot, state] = line.split("\t");
        return { name, slot: slot ?? "", state: state ?? "" };
      });
  } catch {
    return [];
  }
}

/** Ждёт readiness конкретного контейнера слота (issue #8). */
async function waitForNamedContainer(
  name: string,
  timeoutMs = 60_000
): Promise<{ ready: boolean; reason?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = child_process.execFileSync(
        "docker",
        ["inspect", name, "--format", "{{json .State}}"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
      );
      const state = JSON.parse(raw);
      const status = String(state.Status ?? "").toLowerCase();
      if (status === "exited" || status === "dead") {
        return { ready: false, reason: `container exited (code ${state.ExitCode})` };
      }
      if (status === "running") {
        if (state.Health) {
          const health = String(state.Health.Status ?? "").toLowerCase();
          if (health === "healthy") return { ready: true };
          if (health === "unhealthy") return { ready: false, reason: "healthcheck failed" };
        } else {
          await sleepMs(2000);
          return { ready: true };
        }
      }
    } catch {
      // контейнер ещё не создан/compose не вернул имя — ждём
    }
    await sleepMs(500);
  }
  return { ready: false, reason: `readiness timeout ${Math.round(timeoutMs / 1000)}s` };
}

async function warnIfLowMemoryForSlots(): Promise<void> {
  try {
    const meminfo = await fs.readFile("/proc/meminfo", "utf-8");
    const match = /MemAvailable:\s+(\d+) kB/.exec(meminfo);
    if (match && Number(match[1]) < 512 * 1024) {
      console.warn("⚠️  Blue-green: свободной памяти меньше 512 MB — два контейнера могут не поместиться.");
    }
  } catch {}
}

/**
 * issue #8: обновление сервиса через слоты. Новый слот поднимается без
 * стабильных alias'ов, проходит readiness, затем подключается к сетям и
 * только после drain-окна удаляется старый контейнер.
 */
export async function deployBlueGreenService(args: {
  contract: PegasContract;
  projectRoot: string;
  projectName: string;
  runtimeId: string;
  scenario: string;
  serviceName: string;
  deployEnv: NodeJS.ProcessEnv;
  secretValues: Record<string, string>;
}): Promise<void> {
  const { contract, projectRoot, projectName, runtimeId, scenario, serviceName, deployEnv, secretValues } = args;
  const existing = listSlotContainers(runtimeId, scenario, serviceName);
  const running = existing.find((container) => container.state === "running" && container.slot);
  const newSlot: "blue" | "green" = running?.slot === "blue" ? "green" : "blue";

  // Первый blue-green деплой: создаём слот сразу со стабильными alias'ами.
  if (existing.length === 0) {
    await runRuntimeCompose(contract, projectRoot, runtimeId, ["up", "-d", "--build"], deployEnv, secretValues, {
      blueGreen: { service: serviceName, slot: newSlot, active: true },
    });
    return;
  }

  await warnIfLowMemoryForSlots();
  await runRuntimeCompose(contract, projectRoot, runtimeId, ["up", "-d", "--build"], deployEnv, secretValues, {
    blueGreen: { service: serviceName, slot: newSlot, active: false },
  });

  const newContainer = containerName({
    projectName,
    scenario,
    service: `${serviceName}-${newSlot}`,
    runtimeId,
  });

  const readiness = await waitForNamedContainer(newContainer);
  if (!readiness.ready) {
    child_process.execFileSync("docker", ["rm", "-f", newContainer], { stdio: "ignore" });
    throw new Error(`Blue-green: новый слот '${newContainer}' не готов: ${readiness.reason ?? "unknown"}`);
  }

  const projectNetwork = projectNetworkName({ runtimeId, scenario });
  const service = contract.services[serviceName];
  const aliases = [
    serviceName,
    `${runtimeId}-${scenario}-${serviceName}`,
    ...(service.networkAliases?.[scenario] ?? []),
  ];
  const projectAttach = await reconnectContainerWithAliases(newContainer, projectNetwork, aliases);
  if (!projectAttach.success) {
    child_process.execFileSync("docker", ["rm", "-f", newContainer], { stdio: "ignore" });
    throw new Error(`Blue-green: не удалось выдать alias'ы в сети проекта: ${projectAttach.stderr || projectAttach.stdout}`);
  }
  const gatewayAttach = await attachContainerWithAliases(newContainer, "pegas-network", [
    `${runtimeId}-${scenario}-${serviceName}`,
  ]);
  if (!gatewayAttach.success) {
    child_process.execFileSync("docker", ["rm", "-f", newContainer], { stdio: "ignore" });
    throw new Error(`Blue-green: не удалось подключить слот к сети шлюза: ${gatewayAttach.stderr || gatewayAttach.stdout}`);
  }

  const drainMs = Number(process.env.PEGAS_BLUE_GREEN_DRAIN_MS ?? 10_000);
  await sleepMs(Number.isFinite(drainMs) && drainMs >= 0 ? drainMs : 10_000);

  for (const old of existing) {
    if (old.slot === newSlot) continue;
    child_process.execFileSync("docker", ["rm", "-f", old.name], { stdio: "ignore" });
  }
}

async function handleDeployUnlocked(options: DeployOptions = {}): Promise<void> {
  const isJson = options.json ?? false;
  const cwd = options.cwd || process.cwd();
  const rawScenario = options.scenario;
  if (!rawScenario) {
    const errorMsg = "Scenario is required for deploy. Option -s or --scenario is missing.";
    if (isJson) console.log(JSON.stringify({ error: errorMsg }));
    else {
      console.error(`❌ Error: ${errorMsg}`);
      console.error("   Usage: pegas deploy -s <scenario>");
    }
    if (!options.noExit) process.exit(1);
    return;
  }

  const env = rawScenario;

  // issue #20: --resolve — расширение dry-run, а не самостоятельный режим.
  if (options.resolve && !options.dryRun) {
    const errorMsg = "--resolve requires --dry-run: план не применяется и не меняет состояние.";
    if (isJson) console.log(JSON.stringify({ error: errorMsg }));
    else console.error(`❌ Error: ${errorMsg}`);
    if (!options.noExit) process.exit(1);
    return;
  }

  const projectRoot = (await findProjectRoot(cwd)) || cwd;
  const contractPath = path.join(projectRoot, CONTRACT_FILENAME);
  let rawContract: string;
  try {
    rawContract = await fs.readFile(contractPath, "utf-8");
  } catch {
    if (isJson) emitDeployError(`Contract '${CONTRACT_FILENAME}' not found. Run 'pegas init' first.`, [
      {
        code: DIAGNOSTIC_CODES.contractFileMissing,
        stage: "contract",
        message: `Файл ${CONTRACT_FILENAME} не найден в корне проекта.`,
        path: CONTRACT_FILENAME,
      },
    ]);
    else {
      console.error(`❌ Error: Contract '${CONTRACT_FILENAME}' not found in project root (${projectRoot}).`);
      console.error("   Run 'pegas init' to generate it.");
    }
    if (!options.noExit) process.exit(1);
    return;
  }

  let contract: PegasContract;
  try {
    contract = JSON.parse(rawContract);
  } catch (err: any) {
    if (isJson) emitDeployError(`Failed to parse '${path.basename(contractPath)}': Invalid JSON syntax.`, [
      {
        code: DIAGNOSTIC_CODES.contractParseFailed,
        stage: "contract",
        message: `Не удалось разобрать контракт: ${err.message}`,
        path: path.basename(contractPath),
      },
    ], { details: err.message });
    else {
      console.error(`❌ Error: Failed to parse '${path.basename(contractPath)}': Invalid JSON syntax.`);
      console.error(`   ${err.message}`);
    }
    if (!options.noExit) process.exit(1);
    return;
  }

  const contractIssues = validatePegasContract(contract);
  if (contractIssues.length > 0) {
    const details = contractIssues.map((issue) => `${issue.path}: ${issue.message}`);
    if (isJson) emitDeployError("Invalid Pegas contract", contractDiagnostics(contractIssues), { details });
    else {
      console.error("❌ Invalid Pegas contract:");
      for (const detail of details) console.error(`  - ${detail}`);
    }
    if (!options.noExit) process.exit(1);
    return;
  }

  const secretsCheck = await verifySecrets(projectRoot, contract);
  if (!secretsCheck.valid) {
    if (isJson) emitDeployError(
      "Secrets verification failed",
      diagnosticsFromErrors(secretsCheck.errors, DIAGNOSTIC_CODES.secretsInvalid, "secrets"),
      { details: secretsCheck.errors }
    );
    else {
      console.error("❌ Secrets verification failed:");
      for (const err of secretsCheck.errors) console.error(`  - ${err}`);
    }
    if (!options.noExit) process.exit(1);
    return;
  }

  const projectName = contract.projectName || path.basename(projectRoot).toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  const runtimeId = getProjectRuntimeId(projectRoot, projectName);
  let secretValues: Record<string, string> = {};
  try {
    secretValues = Object.fromEntries(parseEnvContent(await fs.readFile(path.join(projectRoot, ".env"), "utf-8")));
  } catch {}
  let native: Awaited<ReturnType<typeof prepareNativeServices>>;
  let retiring = new Map<string, string[]>();
  const hasDocker = Object.values(contract.services).some(s => s.runtime?.[env]?.driver === "docker");
  try {
    if (!contract.scenarios.includes(env)) throw new Error(`Unknown scenario: ${env}`);
    native = await prepareNativeServices(contract, env, projectRoot, runtimeId, secretValues);
    if (!options.dryRun && !options.skipUp && (native.services.size || native.obsolete.length)) {
      await checkNativeHost(native.services.values());
      retiring = previousContainersByService(runtimeId, env, native.services.keys());
    }
  } catch (error) {
    const details = error instanceof Error ? error.message : "Native preflight failed";
    if (isJson) emitDeployError("Deployment preflight failed", [
      { code: DIAGNOSTIC_CODES.runtimeApplyFailed, stage: "runtime", message: details },
    ], { details });
    else console.error(`❌ Deployment preflight failed: ${details}`);
    if (!options.noExit) process.exit(1);
    return;
  }
  const nativeOnly = native.services.size > 0 && !hasDocker;
  const nativeSummary = native.services.size || native.obsolete.length
    ? { systemd: native.summary, removeUnits: native.obsolete, order: native.order } : {};
  const gatewayDir = await findGatewayDir(options.gatewayDir);
  const confDir = getConfDir(gatewayDir);
  // issue #4: dry-run не создаёт каталоги; conf.d нужен только реальному запуску.

  const strictDns = options.strictDns ?? false;
  const skipDnsCheck = options.skipDnsCheck ?? false;
  const skipReadiness = options.skipReadiness ?? false;

  const requestedDomains: string[] = [];
  for (const [, serviceConfig] of Object.entries(contract.services || {})) {
    for (const d of getEnvironmentDomains(serviceConfig, env)) {
      const norm = normalizeDomain(d);
      if (norm && norm !== "yourdomain.com") {
        if (!requestedDomains.includes(norm)) requestedDomains.push(norm);
        const parts = norm.split(".");
        if (!norm.startsWith("www.") && parts.length === 2 && !requestedDomains.includes(`www.${norm}`)) {
          requestedDomains.push(`www.${norm}`);
        }
      }
    }
  }

  // Проект может не иметь HTTP-доменов вовсе: внутренние сервисы (egress-прокси,
  // очереди) живут только в pegas-network. Маршруты шлюза им не нужны.
  const hasDomains = requestedDomains.length > 0;
  if (!hasDomains && !isJson) {
    console.log(`\nℹ️  Сценарий '${env}' без HTTP-доменов: только внутренние сервисы, маршруты шлюза не нужны.`);
  }

  const projectRouteFile = getProjectRouteFilePath(gatewayDir, projectName, env);
  const currentProjectFileName = path.basename(projectRouteFile);

  try {
    const existingFiles = await fs.readdir(confDir);
    for (const file of existingFiles) {
      if (!file.endsWith(".caddy") || file === currentProjectFileName) continue;
      const otherContent = await fs.readFile(path.join(confDir, file), "utf-8");
      const otherRoutes = parseCaddyProjectFile(otherContent, file);
      for (const route of otherRoutes) {
        // Never treat this project's own (other-environment) routes as conflicts.
        if (route.projectName === projectName) continue;
        for (const claimedDomain of route.domains) {
          if (requestedDomains.includes(claimedDomain)) {
            const conflictErr = `Domain '${claimedDomain}' is already owned by project '${route.projectName}' (in ${file}).`;
            if (isJson) emitDeployError(
              "Domain collision",
              [{
                code: DIAGNOSTIC_CODES.domainConflict,
                stage: "dns",
                message: `Домен '${claimedDomain}' уже принадлежит проекту '${route.projectName}' (${file}).`,
              }],
              { domain: claimedDomain, ownerProject: route.projectName, ownerFile: file }
            );
            else {
              console.error(`\n❌ Error: ${conflictErr}`);
              console.error("   Deploy aborted to prevent route hijacking.");
            }
            if (!options.noExit) process.exit(1);
            return;
          }
        }
      }
    }
  } catch (err: any) {
    if (err.code !== "ENOENT") {}
  }

  // issue #22: dry-run публикует матрицу проверок, а не одно слово valid.
  // DNS-статус считается до плана: предупреждения нестрогой проверки видны в JSON.
  let dnsWarnings: string[] = [];
  let dnsStatus: "passed" | "warning" | "not_checked" = "not_checked";
  if (!skipDnsCheck && requestedDomains.length > 0) {
    const dnsResult = await validateDomains(requestedDomains, {
      skipDnsCheck, strictDns, serverIp: options.serverIp, json: isJson, noExit: options.noExit,
    });
    dnsWarnings = dnsResult.warnings;
    dnsStatus = dnsWarnings.length > 0 ? "warning" : "passed";
    if (!dnsResult.valid && strictDns) {
      if (isJson) emitDeployError(
        "Strict DNS validation failed",
        [{
          code: DIAGNOSTIC_CODES.dnsStrictFailed,
          stage: "dns",
          message: "DNS не указывает на этот сервер при --strict-dns.",
        }],
        { warnings: dnsResult.warnings, serverIp: dnsResult.serverIp }
      );
      if (!options.noExit) process.exit(1);
      return;
    }
  }

  if (options.dryRun) {
    // Рид-онли валидация: манифест сценария прогоняется через docker compose config -q
    // (валидация синтаксиса/интерполяции без создания контейнеров), затем печатается план.
    const generated = createRuntimeCompose(contract, {
      projectRoot,
      projectId: runtimeId,
      environment: env,
      secretValues,
    });
    // issue #27: имя compose-проекта — из генератора манифеста (единый источник
    // истины; отдельное вычисление `${runtimeId}-${env}` расходилось с ним).
    const composeProject = generated.composeProject;
    const baseConfigArgs = [
      "compose", "--project-name", composeProject,
      "--project-directory", projectRoot,
      "-f", "-",
    ];
    const result = nativeOnly ? { status: 0, stderr: "", error: undefined } : child_process.spawnSync("docker", [...baseConfigArgs, "config", "-q"], {
      cwd: projectRoot,
      input: generated.content,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.status !== 0) {
      const details = (result.stderr ?? "").trim() || result.error?.message || "docker compose config failed";
      if (isJson) emitDeployError("Docker Compose validation failed", [
        { code: DIAGNOSTIC_CODES.composeConfigFailed, stage: "compose", message: details },
      ], { status: "invalid", env, details });
      else {
        console.error(`❌ Docker Compose validation failed for scenario '${env}':
   ${details.split("\n").join("\n   ")}`);
      }
      if (!options.noExit) process.exit(1);
      return;
    }

    // issue #20: --resolve добавляет нормализованный Compose (без секретов).
    let resolvedCompose: Record<string, any> | null = nativeOnly ? { services: {} } : null;
    if (options.resolve && !nativeOnly) {
      const resolved = child_process.spawnSync("docker", [...baseConfigArgs, "config", "--format", "json"], {
        cwd: projectRoot,
        input: generated.content,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (resolved.status !== 0) {
        const details = (resolved.stderr ?? "").trim() || resolved.error?.message || "docker compose config --format json failed";
        if (isJson) emitDeployError("Docker Compose resolution failed", [
          { code: DIAGNOSTIC_CODES.composeResolveFailed, stage: "compose", message: details },
        ], { status: "invalid", env, details });
        else console.error(`❌ Docker Compose resolution failed for scenario '${env}':\n   ${details.split("\n").join("\n   ")}`);
        if (!options.noExit) process.exit(1);
        return;
      }
      try {
        resolvedCompose = JSON.parse(resolved.stdout ?? "");
      } catch (error: any) {
        const details = `Failed to parse resolved Compose config: ${error?.message ?? "invalid JSON"}`;
        if (isJson) emitDeployError("Docker Compose resolution failed", [
          { code: DIAGNOSTIC_CODES.composeResolveFailed, stage: "compose", message: details },
        ], { status: "invalid", env, details });
        else console.error(`❌ ${details}`);
        if (!options.noExit) process.exit(1);
        return;
      }
    }

    // План: docker-сервисы манифеста + host-сервисы (не попадают в манифест) + маршруты.
    const dockerServices = Object.keys((generated.manifest as any).services ?? {});
    const hostServices = Object.entries(contract.services ?? {})
      .filter(([, svc]) => {
        const rt = (svc as any).runtime?.[env];
        return rt && rt.driver === "bun";
      })
      .map(([name]) => name);
    // issue #27: имена контейнеров читаемы — показываем их в плане, чтобы агент
    // заранее видел, как сервисы будут называться в `docker ps`.
    const containerNames: Record<string, string> = {};
    for (const [svcName, svcDef] of Object.entries<any>((generated.manifest as any).services ?? {})) {
      if (svcDef?.container_name) containerNames[svcName] = svcDef.container_name;
    }
    // issue #22: status "valid" — структурная валидность плана, не гарантия
    // успешного запуска. deployability отделяет проверенное от непроверенного.
    const checks = {
      contract: "passed",
      secrets: "passed",
      domainConflicts: "passed",
      dns: dnsStatus,
      composeConfig: nativeOnly ? "not_applicable" : "passed",
      imageAvailability: "not_checked",
      build: "not_checked",
      hostPortConflicts: "not_checked",
      runtimeReadiness: "not_checked",
    } as const;
    // issue #20: полный план только по явному --resolve; значения секретов
    // вырезаются до сериализации.
    const gateway = await gatewayReport();
    const plan = options.resolve && resolvedCompose
      ? buildDeploymentPlan({
          contract,
          scenario: env,
          runtimeId,
          dockerServices,
          hostServices,
          manifest: generated.manifest as Record<string, any>,
          secretValues,
          resolvedCompose,
        })
      : null;

    if (isJson) {
      console.log(JSON.stringify({
        status: "valid",
        gateway,
        deployability: "not_fully_verified",
        checks,
        warnings: dnsWarnings,
        env,
        project: projectName,
        composeProject,
        dockerServices,
        containerNames,
        hostServices,
        domains: requestedDomains,
        ...(plan ?? {}),
        ...nativeSummary,
      }));
    } else {
      console.log(`\n🧪 Dry-run: сценарий '${env}' проекта '${projectName}' валиден (docker compose config -q прошёл).\n`);
      console.log(`   Gateway: ${JSON.stringify(gateway)}`);
      console.log(`   Compose-проект: ${composeProject}`);
      console.log(`   Docker-сервисы (поднимутся): ${dockerServices.length > 0 ? dockerServices.join(", ") : "—"}`);
      if (dockerServices.length > 0) {
        console.log(`   Имена контейнеров: ${dockerServices.map((s) => containerNames[s] ?? s).join(", ")}`);
      }
      for (const item of native.summary) console.log(`   systemd: ${item.name} → ${item.unit} (${item.executable})`);
      for (const unit of native.obsolete) console.log(`   Remove obsolete unit: ${unit}`);
      if (hostServices.length > 0) console.log(`   Host-сервисы (вне манифеста, запускает разработчик): ${hostServices.join(", ")}`);
      console.log(`   Домены: ${requestedDomains.join(", ")}`);
      console.log(`   Секреты (имена, не значения): ${Object.values(contract.services ?? {}).flatMap((s: any) => s.secrets ?? []).join(", ") || "—"}`);
      if (plan) {
        const planServices = plan.services as any;
        const planRoutes = plan.routes as any[];
        const planSecrets = plan.secrets as any[];
        console.log(`\n   План (--resolve):`);
        console.log(`   Docker: ${planServices.docker.join(", ") || "—"}`);
        if (planServices.host.length > 0) console.log(`   Host: ${planServices.host.join(", ")}`);
        console.log(`   Публикуемые порты: ${planServices.publishedPorts.join(", ") || "—"}`);
        console.log(`   Тома: ${planServices.volumes.join(", ") || "—"}`);
        for (const route of planRoutes) {
          console.log(`   Маршрут: ${route.domain} -> ${route.upstream} (TLS: ${route.tls})`);
        }
        for (const secret of planSecrets) {
          console.log(`   Секрет: ${secret.service}.${secret.name} (${secret.present ? "есть" : "ОТСУТСТВУЕТ"})`);
        }
        console.log(`   Compose: сервисы ${(plan.compose as any).services.join(", ") || "—"}; сети ${(plan.compose as any).networks.join(", ")}; тома ${(plan.compose as any).volumes.join(", ") || "—"}`);
      }
      console.log(`\nℹ️  Ничего не изменено: контейнеры не созданы, маршруты не записаны.`);
      console.log(`   Статус: план структурно валиден; готовность к запуску не подтверждена.`);
      console.log(`   Проверено: контракт, секреты, конфликты доменов, compose config, DNS (${dnsStatus}).`);
      console.log("   Не проверялось: доступность образов, сборка, конфликты host-портов, readiness.");
    }
    return;
  }

  if (!options.skipUp) {
    await fs.mkdir(confDir, { recursive: true });
    if (!isJson) console.log(`\n🚀 [1/3] Starting managed services for scenario '${env}'...`);
    const primaryDomain = requestedDomains[0] || "";
    const deployEnv = {
      ...process.env,
      NODE_ENV: rawScenario === "development" ? "development" : "production",
      ...(primaryDomain ? { APP_DOMAIN: primaryDomain } : {}),
    };
    let gatewayPrepared = false;
    try {
      // Verify/start the shared edge before mutating the application stack.
      // A port conflict must fail before any project service is started.
      if (!nativeOnly || hasDomains) {
        const gatewayResult = await ensureGatewayContainer(gatewayDir);
        if (!gatewayResult.success) throw new Error(gatewayResult.stderr || "Failed to ensure shared Gateway.");
        gatewayPrepared = true;
        const projectNetworkReady = await ensureDockerNetwork(projectNetworkName({ runtimeId, scenario: env }));
        if (!projectNetworkReady) throw new Error(`Could not create or inspect project network for scenario '${env}'.`);
        // issue #29: разделяемые пулы живут вне compose-проекта и должны быть
        // готовы до up — потребители резолвят pegas:// на алиас пула.
        await ensureSharedPoolsForDeploy({ contract, projectRoot, projectName, runtimeId, env });
      }
      // v3: манифест содержит только driver:"docker"-сервисы сценария; host-сервисы не поднимаем
      const blueGreenServices = Object.entries(contract.services ?? {})
        .filter(([, svc]) => svc.strategy?.[env] === "blue-green")
        .map(([name]) => name);
      if (native.services.size || native.obsolete.length) {
        const retiringIds = [...retiring.values()].flat();
        stopContainers(retiringIds);
        try {
          const environment = { ...deployEnv, PEGAS_ENV: rawScenario };
          const manifest = createRuntimeCompose(contract, { projectRoot, projectId: runtimeId, environment: env, secretValues }).manifest;
          await applyMixedDeployment(native, async (name) => {
            if (contract.services[name].scope?.[env] === "shared") return;
            if (blueGreenServices.includes(name)) {
              await deployBlueGreenService({ contract, projectRoot, projectName, runtimeId, scenario: env, serviceName: name, deployEnv: environment, secretValues });
              return;
            }
            const sidecars = Object.entries<any>(manifest.services ?? {}).filter(([, svc]) => svc.labels?.["pegas.backup-for"] === name).map(([key]) => key);
            await runRuntimeCompose(contract, projectRoot, runtimeId, [...DEPLOY_COMPOSE_ARGS, name, ...sidecars], environment, secretValues);
            const consumers = [...native.services.keys()].filter(consumer => contract.services[consumer].dependsOn?.[env]?.[name]);
            if (consumers.length) {
              const result = await waitForContainerReadiness(projectRoot, name, {
                projectId: runtimeId, environment: env, timeoutMs: options.readinessTimeoutMs, gracePeriodMs: options.gracePeriodMs,
                requireHealth: consumers.some(consumer => contract.services[consumer].dependsOn?.[env]?.[name]?.condition === "service_healthy"),
              });
              if (!result.ready) throw new Error(`Dependency ${name} unavailable: ${result.reason}`);
            }
          }, options.readinessTimeoutMs);
        } catch (error) {
          for (const [name, ids] of retiring) {
            const unit = native.services.get(name)?.unit;
            const state = unit ? getSystemdStatus(unit).active : "inactive";
            if (state !== "inactive" && state !== "failed") continue;
            try { startContainers(ids); }
            catch (restartError) { console.error(`⚠️  Could not restore previous container for ${name}:`, restartError instanceof Error ? restartError.message : restartError); }
          }
          throw error;
        }
        try { removeContainers(retiringIds); }
        catch (error) { console.error("⚠️  Could not remove previous containers:", error instanceof Error ? error.message : error); }
      } else if (blueGreenServices.length > 0) {
        for (const serviceName of blueGreenServices) {
          await deployBlueGreenService({
            contract,
            projectRoot,
            projectName,
            runtimeId,
            scenario: env,
            serviceName,
            deployEnv: { ...deployEnv, PEGAS_ENV: rawScenario },
            secretValues,
          });
        }
      } else {
        await runRuntimeCompose(contract, projectRoot, runtimeId, [...DEPLOY_COMPOSE_ARGS], { ...deployEnv, PEGAS_ENV: rawScenario }, secretValues);
      }
    } catch (err: any) {
      if (gatewayPrepared) {
        // Do not leave an otherwise unused shared Gateway running after a failed first deploy.
        await stopGatewayIfUnused(gatewayDir).catch(() => {});
      }
      const message = native.services.size ? "Managed deployment failed" : "Failed to apply the declarative Docker runtime";
      if (isJson) emitDeployError(message, [
        { code: DIAGNOSTIC_CODES.runtimeApplyFailed, stage: "runtime", message: err.message },
      ], { details: err.message });
      else console.error(`❌ Error: ${message}:`, err.message);
      if (!options.noExit) process.exit(1);
      return;
    }

    if (!skipReadiness) {
      // issue #23: readiness проверяет только контейнерные сервисы — манифест
      // поднимает лишь driver:"docker"; host-сервис (bun) контейнера не имеет и
      // ждать его deploy не может (маршруты host-сервисов — зона pegas connect).
      const servicesToCheck: string[] = [];
      for (const [sName, sCfg] of Object.entries(contract.services || {})) {
        if (getEnvironmentDomains(sCfg, env).length > 0 && (sCfg.runtime?.[env]?.driver ?? "docker") === "docker") {
          servicesToCheck.push(sName);
        }
      }
      if (servicesToCheck.length > 0) {
        if (!isJson) console.log(`\n⏳ Checking container readiness for: ${servicesToCheck.join(", ")}...`);
        for (const sName of servicesToCheck) {
          const checkRes = await waitForContainerReadiness(projectRoot, sName, {
            timeoutMs: options.readinessTimeoutMs,
            gracePeriodMs: options.gracePeriodMs,
            projectId: runtimeId,
            environment: env,
          });
          if (!checkRes.ready) {
            const errMsg = `Service '${sName}' failed readiness check: ${checkRes.reason}`;
            if (isJson) emitDeployError(errMsg, [
                { code: DIAGNOSTIC_CODES.runtimeReadinessFailed, stage: "runtime", message: errMsg },
              ], { service: sName, reason: checkRes.reason });
            else {
              console.error(`\n❌ Error: ${errMsg}`);
              console.error("   Deployment aborted before updating Caddy routes.");
            }
            await stopGatewayIfUnused(gatewayDir).catch(() => {});
            if (!options.noExit) process.exit(1);
            return;
          }
          if (!isJson) console.log(`  🟢 Service '${sName}' is ready to accept traffic`);
        }
      }
    }
  }

  // Маршруты — зона pegas connect. Deploy только поднимает docker-сервисы
  // сценария; файлы conf.d он не пишет и не удаляет.
  if (isJson) {
    console.log(JSON.stringify({
      status: "success",
      env,
      project: projectName,
      containers: Object.keys(createRuntimeCompose(contract, { projectRoot, projectId: runtimeId, environment: env, secretValues }).manifest.services ?? {}),
      routes: "managed by pegas connect",
      ...nativeSummary,
    }));
    return;
  }
  console.log(`\n🎉 Project '${projectName}' [${env}] services are up.`);
  console.log(`   Routes are managed by connect: pegas connect -s ${env}\n`);
}

export async function handleDeploy(options: DeployOptions = {}): Promise<void> {
  return withRuntimeLock(() => handleDeployUnlocked(options));
}