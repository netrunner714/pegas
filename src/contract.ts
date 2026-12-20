import { deployOrder } from "./deploy-order.js";
import { gatewayRuntimeSettings } from "./gateway-settings.js";
/**
 * Контракт Pegas v3: загрузка и валидация (docs/internal/rfc/RFC_CONTRACT_V3.md).
 * v2-парсер и харвесты удалены: обратной совместимости нет (major 3.0.0).
 * «Умного» чтения репозитория нет: переход v2→v3 — ручная правка контракта
 * по подсказкам pegas check (docs/internal/rfc/RFC_UX_V3.md, решение №2).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { PegasContract, ServiceContract, ScenarioMap } from "./types.js";
import { classifySharedImage, sharedPoolPort } from "./shared-infra.js";
import {
  BACKUP_DEFAULT_PASSWORD_SECRET,
  BACKUP_MAX_KEEP,
  backupServiceName,
  parseBackupInterval,
} from "./backup.js";

export const CONTRACT_FILENAME = "pegas.json";

/** Канонические наборы полей контракта — сверяются с документацией в тестах. */
export const ROOT_CONTRACT_FIELDS = ["$schema", "projectName", "scenarios", "gateway", "services"] as const;
export const GATEWAY_CONTRACT_FIELDS = ["httpPort", "httpsPort", "admin", "acmeEmail"] as const;
export const SERVICE_CONTRACT_EXTRA_FIELDS = ["env", "secrets", "egress"] as const;

/** Публичный URL JSON Schema контракта: включает IDE-подсказки в pegas.json. */
export const CONTRACT_SCHEMA_URL = "https://netrunner714.ru/pegas/schemas/pegas.json";

/** Паттерн имени сценария (столп 2, правило 4). */
const SCENARIO_NAME_REGEX = /^[a-z0-9-]+$/;

/** Паттерн имени сервиса (как compose service name). */
const SERVICE_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Паттерн имени арендатора разделяемого пула (issue #29).
 * Ограничен алфавитом SQL-идентификаторов: значение становится именем базы и
 * роли PostgreSQL, а также частью имени compose-сервиса, поэтому только нижний
 * регистр, цифры и подчёркивание.
 */
const SHARED_TENANT_NAME_REGEX = /^[a-z_][a-z0-9_]*$/;

/** Сценарные поля сервиса: каждое обязано быть картой по scenarios. */
export const SCENARIO_FIELDS = [
  "runtime", "systemd", "image", "build", "command", "hostCommand", "hostCwd", "port", "ports", "domains", "routes", "protocol", "strategy",
  "publicHost", "volumes", "dependsOn", "healthcheck", "cors",
  "scope", "shared", "networkAliases", "backup",
] as const;

/**
 * Паттерн сетевого алиаса — DNS-метка. Дополнительное имя сервиса в общей
 * `pegas-network`, по которому к нему ходят соседние проекты (issue #31).
 */
const NETWORK_ALIAS_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** DNS-метка hostname: 1..63 символа, буквы/цифры/дефис, без краевых дефисов. */
const HOSTNAME_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Строгая грамматика hostname (issue #11): только DNS-метки, без wildcard,
 * пробелов и управляющих символов. IDN проверяется в punycode-форме.
 * Возвращает текст ошибки или null.
 */
export function validateHostnameGrammar(domain: string): string | null {
  if (domain.length === 0 || domain.length > 253) return "длина hostname вне диапазона 1..253";
  if (/[\u0000-\u0020\u007f]/.test(domain)) return "пробелы и управляющие символы запрещены";
  if (domain.includes("*")) return "wildcard-домены не поддерживаются: нужен явный hostname";
  const ascii = toAsciiDomain(domain);
  const labels = ascii.split(".");
  if (labels.length < 2) return "нужен hostname с точкой (example.com)";
  for (const label of labels) {
    if (!HOSTNAME_LABEL_REGEX.test(label)) return `некорректная DNS-метка "${label}"`;
  }
  return null;
}

export interface ContractValidationIssue {
  path: string;
  message: string;
  /** Стабильный идентификатор правила для машинных диагностик. */
  ruleId?: string;
  /** Допустимые значения, если правило про enum. */
  allowedValues?: string[];
}

/**
 * v2-канонизация имён сред удалена: в v3 имена сценариев обязаны совпадать
 * байт-в-байт с корневым списком scenarios (RFC, столп 2, правило 3).
 * Функция оставлена для вызовов интерфейсов команд, но НЕ канонизирует:
 * неизвестное имя — ошибка валидации.
 */
export function normalizeEnvironment(env: string | undefined, scenarios?: string[]): string {
  const value = (env || "").trim();
  if (!value) {
    if (scenarios && scenarios.length > 0) return scenarios[0];
    return "development";
  }
  return value;
}

/** Убирает протокол, креды, путь, порт и точки из домена (v2-хелпер, семантика сохранена). */
export function normalizeDomain(raw: string): string {
  let domain = raw.trim().toLowerCase();
  domain = domain.replace(/^https?:\/\//, "");
  domain = domain.replace(/^.*@/, "");
  domain = domain.replace(/[/?#].*$/, "");
  domain = domain.replace(/:\d+$/, "");
  domain = domain.replace(/\.+$/, "");
  return domain;
}

/** Punycode-совместимое ASCII-имя домена (для файлов маршрутов; v2-хелпер). */
export function toAsciiDomain(domain: string): string {
  // WHATWG URL делает IDNA→punycode (президент.рф → xn--d1abbgf6aiiy.xn--p1ai)
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return domain;
  }
}

/** Слаг проекта из каталога или имени пакета (v2-хелпер для init/update). */
export function detectProjectSlug(projectDir: string): string {
  const base = path.basename(path.resolve(projectDir));
  return base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

/** Идентификатор рантайм-инсталляции проекта (для алиасов и compose-проекта). */
export function getProjectRuntimeId(projectRoot: string, projectName: string): string {
  const content = JSON.stringify({ projectRoot, projectName });
  return createHash("sha256").update(content).digest("hex").slice(0, 10);
}

/** Домены сервиса для сценария (без канонизации: ключ обязан существовать точно). */
export function getEnvironmentDomains(serviceConfig: ServiceContract, scenario: string): string[] {
  const domains = serviceConfig.domains?.[scenario];
  return Array.isArray(domains) ? domains : [];
}

/** Список сценариев контракта. */
export function listAvailableEnvironments(contract: PegasContract): string[] {
  return contract.scenarios || [];
}

/** Docker-сервисы сценария: единственные, кого поднимает deploy -s <scenario>. */
export function getDockerServices(contract: PegasContract, scenario: string): Record<string, ServiceContract> {
  const out: Record<string, ServiceContract> = {};
  for (const [name, svc] of Object.entries(contract.services || {})) {
    if (svc.runtime?.[scenario]?.driver === "docker") out[name] = svc;
  }
  return out;
}

/** Host-сервисы сценария (driver: "bun") — pegas их не касается. */
export function getHostServices(contract: PegasContract, scenario: string): Record<string, ServiceContract> {
  const out: Record<string, ServiceContract> = {};
  for (const [name, svc] of Object.entries(contract.services || {})) {
    if (svc.runtime?.[scenario]?.driver === "bun") out[name] = svc;
  }
  return out;
}

/**
 * Роль сервиса — производная (столп 4a): domains → web; image без build → infra;
 * build → app. Поля role в контракте нет.
 */
export type ServiceRole = "web" | "infra" | "app";

export function getServiceRole(svc: ServiceContract): ServiceRole {
  if (svc.domains) return "web";
  if (svc.build) return "app";
  if (svc.image) return "infra";
  return "app";
}

/** Статус наружности сервиса в сценарии (столп 4a). */
export type ServiceExposure = "web" | "public-tcp" | "closed";

export function getServiceExposure(contract: PegasContract, name: string, scenario: string): ServiceExposure {
  const svc = contract.services[name];
  if (!svc) return "closed";
  if (svc.domains?.[scenario]?.length) return "web";
  const ports = svc.ports?.[scenario];
  if (ports && ports.length > 0 && (svc.publicHost?.[scenario] || scenario === "development")) return "public-tcp";
  return "closed";
}

/**
 * Валидация v3-контракта: все правила docs/internal/rfc/RFC_CONTRACT_V3.md (столпы 2, 3, 4, 4a, 4b, 5).
 * Рид-онли: ничего не чинит и не дописывает.
 */
export function validatePegasContract(value: unknown): ContractValidationIssue[] {
  const issues: ContractValidationIssue[] = [];
  const add = (p: string, message: string, meta?: { ruleId?: string; allowedValues?: string[] }) =>
    issues.push({ path: p, message, ...meta });

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [{ path: "$", message: "Contract must be a JSON object." }];
  }
  const contract = value as unknown as PegasContract & Record<string, unknown>;

  // --- Корень ---
  if (typeof contract.projectName !== "string" || !contract.projectName.trim()) {
    add("projectName", "Обязательное строковое поле (основа алиасов и dev-доменов).");
  } else if (!/^[a-z0-9][a-z0-9-]*$/.test(contract.projectName)) {
    add("projectName", "Имя проекта: [a-z0-9-]+, начинается с буквы/цифры.");
  }

  if (!Array.isArray(contract.scenarios) || contract.scenarios.length === 0) {
    add("scenarios", "Обязательный непустой список сценариев (источник истины для всех сценарных карт).");
  } else {
    const scenarios = contract.scenarios as string[];
    for (const [i, s] of scenarios.entries()) {
      if (typeof s !== "string" || !SCENARIO_NAME_REGEX.test(s)) {
        add(`scenarios[${i}]`, "Имя сценария: [a-z0-9-]+ (lowercase, без канонизации).");
      }
    }
    if (new Set(scenarios).size !== scenarios.length) {
      add("scenarios", "Имена сценариев не должны повторяться.");
    }
  }

  const scenarios: string[] = Array.isArray(contract.scenarios) ? contract.scenarios : [];
  const knownRootKeys = new Set(["$schema", "projectName", "scenarios", "gateway", "services"]);
  for (const key of Object.keys(contract)) {
    if (!knownRootKeys.has(key)) {
      add(key, `Неизвестное корневое поле. Удалено: env (→ services.<name>.env), runtime (→ services.<name>.runtime), secrets (→ services.<name>.secrets), devGateway (→ gateway), envFile, role, replicas, bootInfra, deploy, hmr, upstream, routes, bindMount.`);
    }
  }

  // --- gateway ---
  if (!contract.gateway || typeof contract.gateway !== "object" || Array.isArray(contract.gateway)) {
    add("gateway", "Обязательная карта конфигурации шлюза по сценариям.");
  } else {
    validateScenarioKeys(contract.gateway as Record<string, unknown>, "gateway", scenarios, add);
    let settings;
    try {
      settings = gatewayRuntimeSettings();
    } catch (error) {
      add("gateway", String(error));
      return issues;
    }
    for (const [scenario, gw] of Object.entries(contract.gateway as Record<string, any>)) {
      if (!gw || typeof gw !== "object" || Array.isArray(gw)) {
        add(`gateway.${scenario}`, "Ожидался объект { httpPort?, httpsPort?, admin?, acmeEmail? }.");
        continue;
      }
      for (const key of Object.keys(gw)) {
        if (!GATEWAY_CONTRACT_FIELDS.some(field => field === key)) {
          add(`gateway.${scenario}.${key}`, "Unsupported project gateway field. Configure host bindings in gateway.json.");
        }
      }
      for (const key of ["httpPort", "httpsPort"] as const) {
        if (gw[key] !== undefined && gw[key] !== settings[key]) {
          add(`gateway.${scenario}.${key}`, `Порт общего шлюза машины: ${settings[key]}. Удалите поле для наследования.`);
        }
      }
      if (gw.admin !== undefined) {
        if (typeof gw.admin !== "boolean") {
          add(`gateway.${scenario}.admin`, "admin — boolean.");
        } else if (gw.admin === true) {
          add(
            `gateway.${scenario}.admin`,
            "Caddy admin endpoint нужен pegas reload и доступен только на loopback: внешний admin не поддерживается, оставьте false."
          );
        }
      }
      if (gw.acmeEmail !== undefined) {
        const email = gw.acmeEmail;
        if (settings.profile && email !== settings.acmeEmail) {
          add(`gateway.${scenario}.acmeEmail`, "ACME email differs from machine profile.");
        }
        if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          add(`gateway.${scenario}.acmeEmail`, "acmeEmail — адрес электронной почты без пробелов (например ops@example.com).");
        }
      }
    }
  }

  // --- services ---
  if (!contract.services || typeof contract.services !== "object" || Array.isArray(contract.services)) {
    add("services", "Обязательная карта сервисов.");
    return issues;
  }
  const services = contract.services as Record<string, ServiceContract & Record<string, unknown>>;
  if (Object.keys(services).length === 0) {
    add("services", "Контракт без сервисов бессмыслен: минимум один сервис.");
  }

  const knownServiceKeys = new Set([...SCENARIO_FIELDS, "egress", "env", "secrets"]);
  const conditions = new Set(["service_started", "service_healthy"]);
  // Алиасы живут в общей сети, поэтому имя обязано быть уникальным в сценарии.
  const usedNetworkAliases = new Map<string, string>();
  const blueGreenCount = new Map<string, number>();

  for (const [name, svc] of Object.entries(services)) {
    if (!SERVICE_NAME_REGEX.test(name)) {
      add(`services.${name}`, "Имя сервиса: [a-z0-9][a-z0-9_-]*.");
    }
    const base = `services.${name}`;

    if (!svc || typeof svc !== "object" || Array.isArray(svc)) {
      add(base, "Сервис обязан быть объектом.");
      continue;
    }

    for (const key of Object.keys(svc)) {
      if (!knownServiceKeys.has(key)) {
        add(`${base}.${key}`, "Неизвестное поле сервиса (удалены: role, envFile, upstream, routes, bindMount, hmr и т.д.).");
      }
    }

    // runtime — обязательная карта по сценариям
    if (!svc.runtime || typeof svc.runtime !== "object" || Array.isArray(svc.runtime)) {
      add(`${base}.runtime`, "Обязательная карта рантайма по сценариям: { <scenario>: { driver } }.");
    } else {
      validateScenarioKeys(svc.runtime as Record<string, unknown>, `${base}.runtime`, scenarios, add);
      for (const [scenario, rt] of Object.entries(svc.runtime as Record<string, any>)) {
        if (!rt || typeof rt !== "object") {
          add(`${base}.runtime.${scenario}`, "Ожидался объект { driver }.");
          continue;
        }
        if (rt.driver !== "docker" && rt.driver !== "bun" && rt.driver !== "systemd") {
          add(`${base}.runtime.${scenario}.driver`, 'driver: "docker" | "bun" | "systemd" — других значений нет.', {
            ruleId: "contract.runtime.driver",
            allowedValues: ["docker", "bun", "systemd"],
          });
        }
        for (const k of Object.keys(rt)) {
          if (k !== "driver") {
            add(`${base}.runtime.${scenario}.${k}`, "В runtime допустимо только поле driver (up-поля нет — RFC, столп 3).");
          }
        }
      }
    }

    // Сценарные поля: полнота матрицы + типы
    for (const field of SCENARIO_FIELDS) {
      if (field === "runtime") continue; // разобран выше
      if ((svc as any)[field] === undefined) continue;
      const raw = (svc as any)[field] as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        add(`${base}.${field}`, "Сценарное поле обязано быть картой { <scenario>: значение } (Zero Scalars, без исключений).");
        continue;
      }
      validateScenarioKeys(raw, `${base}.${field}`, scenarios, add);
    }

    // env: каждый ключ — карта сценариев
    if (svc.env !== undefined) {
      if (!svc.env || typeof svc.env !== "object" || Array.isArray(svc.env)) {
        add(`${base}.env`, "env — объект { KEY: { <scenario>: значение } }.");
      } else {
        for (const [key, val] of Object.entries(svc.env)) {
          if (val === null || typeof val !== "object" || Array.isArray(val)) {
            add(`${base}.env.${key}`, "Значение env-ключа обязано быть картой по сценариям (скаляры запрещены — Zero Scalars).");
            continue;
          }
          validateScenarioKeys(val as Record<string, unknown>, `${base}.env.${key}`, scenarios, add);
          for (const [sc, v] of Object.entries(val as Record<string, unknown>)) {
            if (typeof v !== "string") {
              add(`${base}.env.${key}.${sc}`, "Значение env-переменной — строка.");
              continue;
            }
            // Service discovery: "pegas://<имя-сервиса>" — ссылка на внутренний адрес.
            if (v.startsWith("pegas://")) {
              const target = v.slice("pegas://".length);
              const targetSvc = contract.services[target];
              if (!targetSvc) {
                add(`${base}.env.${key}.${sc}`, `pegas://${target} — сервиса нет в контракте (опечатка?).`);
              } else if (targetSvc.runtime?.[sc]?.driver === "bun") {
                add(`${base}.env.${key}.${sc}`, `pegas://${target} — цель в сценарии "${sc}" на host-драйвере (bun): внутренний адрес контейнерам недоступен.`);
              } else if (typeof targetSvc.port?.[sc] !== "number") {
                add(`${base}.env.${key}.${sc}`, `pegas://${target} — у цели нет port в сценарии "${sc}" (internalUrl требует логический порт).`);
              }
            }
          }
        }
      }
    }

    // secrets: плоский массив имён
    if (svc.secrets !== undefined) {
      if (!Array.isArray(svc.secrets) || svc.secrets.some((s) => typeof s !== "string" || !/^[A-Z0-9_]+$/.test(s))) {
        add(`${base}.secrets`, "Массив имён секретных ключей [A-Z0-9_]+ (интерфейс зависимостей; значения — в .env/CI).");
      }
    }

    // Правила по сценариям (столпы 4, 4a, 4b)
    for (const scenario of scenarios) {
      const sc = scenario;
      const rt = svc.runtime?.[sc];
      const isHost = rt?.driver === "bun";
      const isDocker = rt?.driver === "docker";
      const prefix = `${base}${scenarios.length > 1 ? `.${sc}` : ""}`;

      const systemd = svc.systemd?.[sc];
      if (rt?.driver === "systemd") {
        if (!systemd || typeof systemd !== "object" || Array.isArray(systemd)) {
          add(`${prefix} systemd`, "Для systemd обязательны параметры процесса.");
        } else {
          for (const key of Object.keys(systemd)) if (!["executable", "args", "cwd", "user", "restart", "stopTimeoutSec", "preStart"].includes(key)) add(`${prefix} systemd.${key}`, "Неизвестный параметр.");
          for (const key of ["executable", "user"] as const) if (typeof systemd[key] !== "string" || !systemd[key]) add(`${prefix} systemd.${key}`, "Ожидается непустая строка.");
          if (systemd.cwd !== undefined && (typeof systemd.cwd !== "string" || !systemd.cwd)) add(`${prefix} systemd.cwd`, "Ожидается непустая строка.");
          for (const key of ["args", "preStart"] as const) if (systemd[key] !== undefined && (!Array.isArray(systemd[key]) || systemd[key]!.some((x) => typeof x !== "string"))) add(`${prefix} systemd.${key}`, "Ожидается массив строк.");
          if (Array.isArray(systemd.preStart) && !systemd.preStart[0]) add(`${prefix} systemd.preStart`, "Нужен исполняемый файл.");
          if (!["no", "on-failure", "always"].includes(systemd.restart)) add(`${prefix} systemd.restart`, "Неизвестная политика перезапуска.");
          if (!Number.isInteger(systemd.stopTimeoutSec) || systemd.stopTimeoutSec < 1) add(`${prefix} systemd.stopTimeoutSec`, "Ожидается положительное целое число секунд.");
        }
      } else if (systemd != null) add(`${prefix} systemd`, "Параметры допустимы только для systemd.");

      const hostCommand = svc.hostCommand?.[sc];
      if (hostCommand !== undefined && hostCommand !== null) {
        if (!Array.isArray(hostCommand) || hostCommand.length === 0 || hostCommand.some((arg) => typeof arg !== "string") || !hostCommand[0]) {
          add(`${prefix} hostCommand`, "hostCommand — непустой массив executable и аргументов либо null.");
        } else if (!isHost) {
          add(`${prefix} hostCommand`, "hostCommand допустим только для host-сервиса; в docker-сценарии укажите null.");
        }
      }
      const hostCwd = svc.hostCwd?.[sc];
      if (hostCwd !== undefined && hostCwd !== null) {
        if (typeof hostCwd !== "string" || !hostCwd || path.isAbsolute(hostCwd) || hostCwd.split(/[\\/]/).includes("..")) {
          add(`${prefix} hostCwd`, "hostCwd — относительный путь внутри проекта либо null.");
        } else if (!isHost) {
          add(`${prefix} hostCwd`, "hostCwd допустим только для host-сервиса; в docker-сценарии укажите null.");
        }
      }

      // domains: только HTTP + только с портом + не при host-драйвере
      const domains = (svc.domains as ScenarioMap<string[]> | undefined)?.[sc];
      const domainList = domains;
      const routes = svc.routes?.[sc];
      if (routes !== undefined) {
        const routePath = `${base}.routes.${sc}`;
        if (!Array.isArray(routes)) {
          add(routePath, "Маршруты — массив объектов { path, match, to, stripPrefix? }.");
        } else {
          if (routes.length && (!Array.isArray(domains) || domains.length === 0)) {
            add(routePath, "Маршруты требуют домен у сервиса-владельца.");
          }
          if (routes.length && Array.isArray(domains)) {
            for (const [otherName, other] of Object.entries(services)) {
              if (otherName === name || !other || typeof other !== "object") continue;
              const otherDomains = other.domains?.[sc];
              if (!Array.isArray(otherDomains)) continue;
              const conflicts = domains.filter((d) => typeof d === "string" && otherDomains.some((o) => typeof o === "string" && normalizeDomain(o) === normalizeDomain(d)));
              if (conflicts.length) add(routePath, `Домены ${conflicts.join(", ")} также принадлежат сервису ${otherName}.`);
            }
          }
          const seen = new Set<string>();
          for (const [index, route] of routes.entries()) {
            const p = `${routePath}[${index}]`;
            if (!route || typeof route !== "object" || Array.isArray(route)) {
              add(p, "Маршрут должен быть объектом.");
              continue;
            }
            for (const key of Object.keys(route)) {
              if (!["path", "match", "to", "stripPrefix"].includes(key)) add(`${p}.${key}`, "Неизвестное поле маршрута.");
            }
            const validPath = typeof route.path === "string" && /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/.test(route.path)
              && !route.path.split("/").some((part) => part === "." || part === "..");
            if (!validPath) add(`${p}.path`, "Путь должен начинаться с / и содержать только безопасные сегменты без завершающего /.");
            if (route.match !== "exact" && route.match !== "prefix") add(`${p}.match`, 'Ожидается "exact" или "prefix".');
            if (route.match === "prefix" && route.path === "/") add(`${p}.path`, "Корневой prefix поглощает fallback.");
            if (route.stripPrefix !== undefined && typeof route.stripPrefix !== "boolean") add(`${p}.stripPrefix`, "Ожидается boolean.");
            if (route.stripPrefix && route.match !== "prefix") add(`${p}.stripPrefix`, "Удаление префикса допустимо только для prefix.");
            const target = typeof route.to === "string" && Object.hasOwn(services, route.to) ? services[route.to] : undefined;
            if (!target || typeof target !== "object" || !target.runtime?.[sc] || !Number.isInteger(target.port?.[sc]) || target.port![sc] < 1 || target.port![sc] > 65535) {
              add(`${p}.to`, "Целевой сервис должен существовать и иметь runtime и port в этом сценарии.");
            } else if ((target.protocol?.[sc] && target.protocol[sc] !== "http") || classifySharedImage(target.image?.[sc])) {
              add(`${p}.to`, "Целевой сервис должен принимать HTTP; маршрутизация других протоколов не поддерживается.");
            } else if (target.runtime[sc].driver === "bun" && sc !== "development") {
              add(`${p}.to`, "Host-цель маршрута допускается только в development.");
            }
            const key = `${route.match}:${typeof route.path === "string" ? route.path.toLowerCase() : route.path}`;
            if (seen.has(key)) add(p, "Повторяющийся маршрут.");
            seen.add(key);
          }
        }
      }
      if (domains !== undefined && Array.isArray(domains) && domains.length > 0) {
        if (isHost && sc !== "development") {
          add(`${prefix} domains`, "Домены при driver: \"bun\" разрешены только в development (dev-маршруты connect); в не-dev сценариях host-сервис не маршрутизируется.");
        }
        if (isDocker && domains.some((d) => d.endsWith(".localhost"))) {
          // dev-домен в docker-сценарии не запрещён жёстко (docker-dev возможен), но в не-dev — ошибка
        }
        const port = (svc.port as ScenarioMap<number> | undefined)?.[sc];
        if (port === undefined) {
          add(`${prefix} domains`, "Домены требуют port (логический порт upstream-а).");
        }
        for (const d of domains) {
          if (typeof d !== "string" || d.trim() !== normalizeDomain(d) || !d.includes(".")) {
            add(`${prefix} domains`, `Некорректный домен \"${d}\": только голый домен, без схемы/порта/пути.`);
            continue;
          }
          const grammarError = validateHostnameGrammar(d);
          if (grammarError) {
            add(`${prefix} domains`, `Некорректный домен \"${d}\": ${grammarError}.`);
          }
        }
      }

      // publicHost/ports — статус public-tcp
      const ports = (svc.ports as ScenarioMap<string[]> | undefined)?.[sc];
      const publicHost = (svc.publicHost as ScenarioMap<string> | undefined)?.[sc];
      const portsNonEmpty = Array.isArray(ports) && ports.length > 0;
      if (portsNonEmpty && sc !== "development" && !publicHost) {
        add(`${prefix} ports`, "Непустой ports вне development требует publicHost (статус public-tcp; осознанная публикация).");
      }
      if (publicHost && !portsNonEmpty) {
        add(`${prefix} publicHost`, "publicHost без непустых ports — бесполезное имя (столп 4a).");
      }
      if (publicHost !== undefined && typeof publicHost !== "string") {
        add(`${prefix} publicHost.${sc}`, "publicHost — DNS-имя (строка), порт публикации задаётся в ports.");
      }
      if (isHost && portsNonEmpty) {
        // host-процесс и так на хосте: проброс портов Docker не применим
        add(`${prefix} ports`, "ports несовместим с driver: \"bun\" (host-процесс уже на хосте).");
      }

      // networkAliases: дополнительные имена в общей сети для соседних проектов
      const networkAliases = (svc.networkAliases as ScenarioMap<string[]> | undefined)?.[sc];
      if (networkAliases !== undefined) {
        if (!Array.isArray(networkAliases)) {
          add(`${prefix} networkAliases`, "networkAliases — массив DNS-имён.");
        } else if (isHost && networkAliases.length > 0) {
          add(`${prefix} networkAliases`, 'networkAliases несовместимы с driver: "bun" — у host-процесса нет контейнера в pegas-network.');
        } else {
          for (const alias of networkAliases) {
            if (typeof alias !== "string" || !NETWORK_ALIAS_REGEX.test(alias)) {
              add(`${prefix} networkAliases`, `Некорректный алиас "${String(alias)}": DNS-метка [a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?.`);
              continue;
            }
            const key = `${sc}:${alias}`;
            const owner = usedNetworkAliases.get(key);
            if (owner !== undefined && owner !== name) {
              add(`${prefix} networkAliases`, `Алиас "${alias}" уже занят сервисом "${owner}" в сценарии "${sc}".`);
              continue;
            }
            usedNetworkAliases.set(key, name);
          }
        }
      }

      // dependsOn: при host-драйвере только {}
      const depends = (svc.dependsOn as ScenarioMap<Record<string, { condition: string }>> | undefined)?.[sc];
      if (depends != null && isHost && Object.keys(depends).length > 0) {
        add(`${prefix} dependsOn`, "Зависимости при host-драйвере запрещены (супервизора нет): используйте {}.");
      }
      if (depends != null) {
        for (const [depName, dep] of Object.entries(depends)) {
          if (!services[depName]) {
            add(`${prefix} dependsOn.${depName}`, "Зависимость ссылается на несуществующий сервис.");
          }
          if (!dep || typeof dep !== "object" || !conditions.has(dep.condition)) {
            add(`${prefix} dependsOn.${depName}.condition`, 'condition обязателен: "service_started" | "service_healthy".');
          }
          if (dep?.condition === "service_healthy" && services[depName]?.runtime?.[sc]?.driver === "systemd" && typeof services[depName]?.healthcheck?.[sc] !== "string") {
            add(`${prefix} dependsOn.${depName}`, "service_healthy для systemd требует HTTP healthcheck.");
          }
          const depDocker = ["docker", "systemd"].includes(services[depName]?.runtime?.[sc]?.driver ?? "");
          if (depName in services && !depDocker) {
            add(`${prefix} dependsOn.${depName}`, "Зависимость возможна только от docker-сервиса этого же сценария.");
          }
        }
      }

      // cors: boolean | string[] | { origins, credentials, ... }. CORS отражает
      // Origin только из явного allowlist: wildcard "*" запрещён (issue #12).
      const corsValue = (svc.cors as ScenarioMap<unknown> | undefined)?.[sc];
      if (corsValue !== undefined && corsValue !== null && typeof corsValue !== "boolean") {
        const isObject = typeof corsValue === "object" && !Array.isArray(corsValue);
        if (!isObject && !Array.isArray(corsValue)) {
          add(`${prefix} cors`, "cors — boolean, массив origins или объект { origins, methods, headers, credentials, maxAge, exposeHeaders }.");
        } else {
          const origins = Array.isArray(corsValue)
            ? corsValue
            : (corsValue as { origins?: unknown }).origins;
          const originsPath = `${prefix} cors${Array.isArray(corsValue) ? "" : ".origins"}`;
          if (origins !== undefined) {
            if (!Array.isArray(origins) || origins.some((origin) => typeof origin !== "string" || origin.trim() === "")) {
              add(originsPath, "origins — массив непустых строк-доменов.");
            } else if (origins.some((origin) => String(origin).includes("*"))) {
              add(originsPath, 'wildcard "*" в origins запрещён: CORS отражает Origin только из явного allowlist.');
            }
          }
          if (isObject) {
            const corsConfig = corsValue as Record<string, unknown>;
            if (corsConfig.credentials !== undefined && typeof corsConfig.credentials !== "boolean") {
              add(`${prefix} cors.credentials`, "credentials — boolean: true включает Access-Control-Allow-Credentials для явно разрешённых origins.");
            }
            for (const listKey of ["methods", "headers", "exposeHeaders"] as const) {
              const list = corsConfig[listKey];
              if (list !== undefined && (!Array.isArray(list) || list.some((item) => typeof item !== "string" || item.trim() === ""))) {
                add(`${prefix} cors.${listKey}`, `${listKey} — массив непустых строк.`);
              }
            }
            if (corsConfig.maxAge !== undefined && (typeof corsConfig.maxAge !== "number" || corsConfig.maxAge < 0)) {
              add(`${prefix} cors.maxAge`, "maxAge — неотрицательное число секунд.");
            }
          }
        }
      }

      // protocol: явная схема endpoint-а для service discovery (issue #16).
      const protocol = (svc.protocol as ScenarioMap<unknown> | undefined)?.[sc];
      if (protocol !== undefined) {
        if (typeof protocol !== "string" || !/^[a-z][a-z0-9+.-]*$/.test(protocol)) {
          add(`${prefix} protocol`, "protocol — схема URL [a-z][a-z0-9+.-]* (http, https, grpc, postgresql, mysql...).");
        } else if (svc.egress && protocol !== "http") {
          add(`${prefix} protocol`, 'egress-сервис — HTTP-прокси: единственное допустимое значение — "http".');
        }
      }

      // strategy: способ обновления (issue #8). blue-green — только stateless
      // HTTP-сервис; в первой версии — не больше одного на сценарий.
      const strategy = (svc.strategy as ScenarioMap<unknown> | undefined)?.[sc];
      if (strategy !== undefined) {
        if (strategy !== "recreate" && strategy !== "blue-green") {
          add(`${prefix} strategy`, 'strategy: "recreate" | "blue-green" — других значений нет.', {
            ruleId: "contract.strategy",
            allowedValues: ["recreate", "blue-green"],
          });
        } else if (strategy === "blue-green") {
          if (isHost) {
            add(`${prefix} strategy`, 'blue-green доступен только docker-сервису (driver: "docker").');
          }
          if (!domainList || domainList.length === 0) {
            add(`${prefix} strategy`, "blue-green требует domains: переключение идёт через маршрут шлюза.");
          }
          const strategyVolumes = (svc.volumes as ScenarioMap<string[]> | undefined)?.[sc] ?? [];
          if (strategyVolumes.length > 0) {
            add(`${prefix} strategy`, "blue-green несовместим с volumes: два слота не могут делить состояние.");
          }
          if ((svc.scope as ScenarioMap<unknown> | undefined)?.[sc] === "shared") {
            add(`${prefix} strategy`, 'blue-green несовместим со scope: "shared".');
          }
          if ((svc as any).egress !== undefined) {
            add(`${prefix} strategy`, "blue-green несовместим с egress-сервисом.");
          }
          if ((svc.backup as ScenarioMap<unknown> | undefined)?.[sc]) {
            add(`${prefix} strategy`, "blue-green несовместим с backup.");
          }
          blueGreenCount.set(sc, (blueGreenCount.get(sc) ?? 0) + 1);
          if ((blueGreenCount.get(sc) ?? 0) > 1) {
            add(`${prefix} strategy`, "В первой версии blue-green поддерживает один сервис на сценарий.");
          }
        }
      }

      // docker-сервису нужен image или build; host-сервису — ни image, ни build в этом сценарии
      if (isDocker) {
        const image = (svc.image as ScenarioMap<string> | undefined)?.[sc];
        const build = (svc.build as ScenarioMap<unknown> | undefined)?.[sc];
        if (!image && !build) {
          add(`${prefix}`, "docker-сервису нужен image или build в этом сценарии.");
        }
      }
      if (isHost || rt?.driver === "systemd") {
        const image = (svc.image as ScenarioMap<string> | undefined)?.[sc];
        const build = (svc.build as ScenarioMap<unknown> | undefined)?.[sc];
        const command = (svc.command as ScenarioMap<string[]> | undefined)?.[sc];
        const volumes = (svc.volumes as ScenarioMap<string[]> | undefined)?.[sc];
        if (image) add(`${prefix} image`, "image несовместим с driver: \"bun\" (host-сервис не имеет образа).");
        if (build) add(`${prefix} build`, "build несовместим с driver: \"bun\" (host-сервис не собирается).");
        if (command) add(`${prefix} command`, "command — команда контейнера; при driver: \"bun\" неприменима.");
        if (Array.isArray(volumes) && volumes.length > 0) add(`${prefix} volumes`, "volumes — тома контейнера; при driver: \"bun\" неприменимы.");
      }

      // healthcheck: строка-URL для host, объект/null для docker
      const hc = (svc.healthcheck as ScenarioMap<unknown> | undefined)?.[sc];
      if (hc !== undefined && hc !== null) {
        if (isHost && typeof hc !== "string") {
          add(`${prefix} healthcheck`, "Для host-сервиса healthcheck — строка HTTP ping-URL (или null).");
        }
        if (rt?.driver === "systemd") {
          try {
            if (typeof hc !== "string") throw new Error();
            const url = new URL(hc);
            if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) throw new Error();
          } catch { add(`${prefix} healthcheck`, "Для systemd нужен HTTP(S) URL loopback без учётных данных либо null."); }
        }
        if (isDocker && (typeof hc === "string" || !Array.isArray((hc as any)?.test))) {
          add(`${prefix} healthcheck`, 'Для docker-сервиса healthcheck — объект { test: [...] } (compose-формат) или null.');
        }
      }

      // scope / shared (issue #29): разделяемый инфраструктурный пул
      const scope = (svc.scope as ScenarioMap<unknown> | undefined)?.[sc];
      const shared = (svc.shared as ScenarioMap<unknown> | undefined)?.[sc];

      if (scope !== undefined && scope !== "isolated" && scope !== "shared") {
        add(`${prefix} scope`, 'scope: "isolated" | "shared" — других значений нет.', {
          ruleId: "contract.scope",
          allowedValues: ["isolated", "shared"],
        });
      }

      if (scope === "shared") {
        if (isHost) {
          add(`${prefix} scope`, 'scope: "shared" несовместим с driver: "bun" — пул это контейнер, host-процесс разделить нельзя.');
        }
        const image = (svc.image as ScenarioMap<string> | undefined)?.[sc];
        const build = (svc.build as ScenarioMap<unknown> | undefined)?.[sc];
        if (build) {
          add(`${prefix} build`, 'build несовместим с scope: "shared" — содержимое собранного образа принадлежит проекту, разделять его нельзя.');
        }
        if (!image) {
          add(`${prefix} image`, 'scope: "shared" требует публичный образ инфраструктуры (postgres:18-alpine, redis:7-alpine).');
        } else if (!classifySharedImage(image)) {
          add(`${prefix} image`, `Образ "${image}" не является поддерживаемой разделяемой инфраструктурой. Поддерживаются postgres, pgvector, timescaledb, postgis, redis, valkey; для прочего используйте scope: "isolated".`);
        }
        const sharedPort = (svc.port as ScenarioMap<number> | undefined)?.[sc];
        if (typeof sharedPort !== "number") {
          add(`${prefix} port`, 'scope: "shared" требует port: по нему формируется адрес пула в сети pegas-network.');
        } else {
          const profile = image ? classifySharedImage(image) : null;
          if (profile) {
            const expectedPort = sharedPoolPort(profile.kind);
            if (sharedPort !== expectedPort) {
              add(
                `${prefix} port`,
                `scope: "shared" не настраивает порт внутри пула: ${profile.kind} слушает ${expectedPort}. Укажите port: ${expectedPort} (получено ${sharedPort}).`
              );
            }
          }
        }

        if (shared === undefined || shared === null) {
          add(`${prefix} shared`, 'scope: "shared" требует объект { name } — имя базы/роли (postgres) или префикса ключей (redis).');
        } else if (typeof shared !== "object" || Array.isArray(shared)) {
          add(`${prefix} shared`, "shared — объект { name, secret? } (или null для изолированного сценария).");
        } else {
          const tenantName = (shared as { name?: unknown }).name;
          if (typeof tenantName !== "string" || !SHARED_TENANT_NAME_REGEX.test(tenantName)) {
            add(`${prefix} shared.name`, "Имя арендатора: [a-z_][a-z0-9_]* — оно становится именем базы и роли PostgreSQL, поэтому другие символы недопустимы.");
          }
          const secretName = (shared as { secret?: unknown }).secret;
          if (secretName !== undefined) {
            if (typeof secretName !== "string" || !/^[A-Z0-9_]+$/.test(secretName)) {
              add(`${prefix} shared.secret`, "secret — имя секретного ключа [A-Z0-9_]+ (значение берётся из .env).");
            } else if (!Array.isArray(svc.secrets) || !svc.secrets.includes(secretName)) {
              add(`${prefix} shared.secret`, `Секрет "${secretName}" не объявлен в services.${name}.secrets: значение не будет доступно при подготовке арендатора.`);
            }
          }
        }

        // Пул поднимается с готовым томом: собственные тома сервиса привели бы к
        // двум источникам данных, поэтому в разделяемом сценарии они запрещены.
        const volumes = (svc.volumes as ScenarioMap<string[]> | undefined)?.[sc];
        if (Array.isArray(volumes) && volumes.length > 0) {
          add(`${prefix} volumes`, 'volumes несовместимы с scope: "shared" — данные хранятся в томе пула, который pegas создаёт и сохраняет сам.');
        }
        // Пул живёт вне compose-проекта: dependsOn от него не сработает.
        const depends = (svc.dependsOn as ScenarioMap<Record<string, unknown>> | undefined)?.[sc];
        if (depends && Object.keys(depends).length > 0) {
          add(`${prefix} dependsOn`, 'dependsOn несовместим с scope: "shared" — pegas поднимает пул до compose-проекта и ожидает его готовности.');
        }
      } else if (shared !== undefined && shared !== null) {
        add(`${prefix} shared`, `shared без scope: "shared" в этом сценарии — уберите поле или объявите scope: "shared".`);
      }

      // egress: HTTP-прокси с VLESS/Reality-выходом. Порт наружу не публикуется,
      // секрет обязан быть объявлен у сервиса, а образ — готовый (без build).
      const egress = (svc as { egress?: unknown }).egress;
      if (egress !== undefined) {
        if (typeof egress !== "object" || egress === null || Array.isArray(egress)) {
          add(`${prefix} egress`, "egress — объект { secret }.");
        } else {
          const e = egress as Record<string, unknown>;
          for (const key of Object.keys(e)) {
            if (key !== "secret") add(`${prefix} egress.${key}`, "Неизвестное поле egress (допустим только secret).");
          }
          const secret = typeof e.secret === "string" ? e.secret.trim() : "";
          if (!/^[A-Z0-9_]+$/.test(secret)) {
            add(`${prefix} egress.secret`, "secret — имя ключа из .env [A-Z0-9_]+.");
          } else if (!Array.isArray(svc.secrets) || !svc.secrets.includes(secret)) {
            add(`${prefix} egress.secret`, `Секрет "${secret}" обязан быть в services.${name}.secrets.`);
          }
          const image = (svc.image as ScenarioMap<string> | undefined)?.[sc];
          const build = (svc.build as ScenarioMap<unknown> | undefined)?.[sc];
          const egressPort = (svc.port as ScenarioMap<number> | undefined)?.[sc];
          const egressPorts = (svc.ports as ScenarioMap<string[]> | undefined)?.[sc];
          if (!isDocker) add(`${prefix} egress`, 'egress доступен только docker-сервису.');
          if (build) add(`${prefix} egress`, "egress несовместим с build: нужен готовый образ Xray.");
          if (!image) add(`${prefix} egress`, "egress требует image с Xray.");
          if (Array.isArray(egressPorts) && egressPorts.length > 0) {
            add(`${prefix} egress`, "egress не публикует порты наружу: ports должен быть пустым.");
          }
          if (typeof egressPort !== "number") {
            add(`${prefix} egress`, "egress требует port для внутреннего HTTP-прокси.");
          }
          if (scope === "shared") add(`${prefix} egress`, 'egress несовместим со scope: "shared".');
        }
      }

      // backup: автобэкап PostgreSQL-сервиса. Политика в контракте,
      // сайдкар в compose генерирует Pegas; cron на хосте не нужен.
      const backup = (svc.backup as ScenarioMap<unknown> | undefined)?.[sc];
      if (backup !== undefined && backup !== null) {
        if (typeof backup !== "object" || Array.isArray(backup)) {
          add(`${prefix} backup`, "backup — объект { every, keep } или null (выключено).");
        } else {
          const b = backup as Record<string, unknown>;
          const image = (svc.image as ScenarioMap<string> | undefined)?.[sc];
          const build = (svc.build as ScenarioMap<unknown> | undefined)?.[sc];
          if (!isDocker) add(`${prefix} backup`, 'backup доступен только docker-сервису PostgreSQL (driver: "docker").');
          if (build) add(`${prefix} backup`, "backup несовместим с build: нужен готовый образ PostgreSQL.");
          if (scope === "shared") add(`${prefix} backup`, 'backup несовместим со scope: "shared" — пока поддерживается только isolated PostgreSQL.');
          if (image && classifySharedImage(image)?.kind !== "postgres") {
            add(`${prefix} backup`, `backup поддерживается только для образов PostgreSQL (сейчас "${image}").`);
          }
          if (typeof b.every !== "string" || parseBackupInterval(b.every) === null) {
            add(`${prefix} backup.every`, 'every — интервал вида "1h", "30m", "7d" (минимум 1 минута).');
          }
          const keep = b.keep;
          if (typeof keep !== "number" || !Number.isInteger(keep) || keep < 1 || keep > BACKUP_MAX_KEEP) {
            add(`${prefix} backup.keep`, `keep — целое число от 1 до ${BACKUP_MAX_KEEP} (сколько последних дампов хранить).`);
          }
          const allowed = new Set(["every", "keep", "user", "database", "passwordSecret"]);
          for (const key of Object.keys(b)) {
            if (!allowed.has(key)) add(`${prefix} backup.${key}`, "Неизвестное поле backup (допустимы every, keep, user, database, passwordSecret).");
          }
          for (const key of ["user", "database"] as const) {
            if (b[key] !== undefined && (typeof b[key] !== "string" || !String(b[key]).trim())) {
              add(`${prefix} backup.${key}`, `${key} — непустая строка.`);
            }
          }
          if (b.passwordSecret !== undefined && (typeof b.passwordSecret !== "string" || !/^[A-Z0-9_]+$/.test(b.passwordSecret))) {
            add(`${prefix} backup.passwordSecret`, "passwordSecret — имя секретного ключа [A-Z0-9_]+.");
          }
          const passwordSecret = typeof b.passwordSecret === "string" && b.passwordSecret
            ? b.passwordSecret
            : BACKUP_DEFAULT_PASSWORD_SECRET;
          if (!Array.isArray(svc.secrets) || !svc.secrets.includes(passwordSecret)) {
            add(`${prefix} backup`, `Секрет ${passwordSecret} не объявлен в services.${name}.secrets: пароль для pg_dump недоступен.`);
          }
          if (services[backupServiceName(name)]) {
            add(`${prefix} backup`, `Имя сервиса ${backupServiceName(name)} уже занято: backup создаёт его автоматически.`);
          }
        }
      }
    }
  }

  if (!issues.length) {
    for (const scenario of scenarios) {
      try { deployOrder(services, scenario); }
      catch (error) { add("services.dependsOn", String(error)); }
    }
  }
  return issues;
}

/** Полнота и точность ключей сценарной карты (столп 2, правило 2). */
function validateScenarioKeys(
  map: Record<string, unknown>,
  path: string,
  scenarios: string[],
  add: (p: string, message: string) => void
): void {
  const keys = Object.keys(map);
  for (const s of scenarios) {
    if (!keys.includes(s)) {
      add(path, `Сценарная карта неполна: нет ключа \"${s}\" (список scenarios — источник истины).`);
    }
  }
  for (const k of keys) {
    if (!scenarios.includes(k)) {
      add(path, `Лишний ключ \"${k}\": не объявлен в scenarios (включая опечатки — это ошибка, не игнор).`);
    }
  }
}

/** Читает и валидирует контракт с диска; выбрасывает ошибку с описанием issues. */
export async function loadContract(projectRoot: string): Promise<PegasContract> {
  const contractPath = path.join(projectRoot, CONTRACT_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(contractPath, "utf-8");
  } catch {
    throw new Error(`Контракт ${CONTRACT_FILENAME} не найден в ${projectRoot}. Напишите контракт по схеме ${CONTRACT_SCHEMA_URL} (см. llms-контекст: pegas llms).`);
  }
  let contract: PegasContract;
  try {
    contract = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`Некорректный JSON в ${contractPath}: ${err?.message || err}`);
  }
  const issues = validatePegasContract(contract);
  if (issues.length > 0) {
    const details = issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    throw new Error(`Контракт ${CONTRACT_FILENAME} невалиден (${issues.length}): ${details}`);
  }
  return contract;
}
