import { prepareSystemdPlan } from "../systemd.js";
import { gatewayReport } from "../gateway-report.js";
import fs from "node:fs/promises";
import path from "node:path";
import { getEnvironmentDomains, validatePegasContract, type ContractValidationIssue } from "../contract.js";
import { auditNextjsDevOrigins, type NextjsAuditFinding } from "../nextjs-audit.js";
import { auditEnvBranches, type EnvBranchFinding } from "../env-branch-audit.js";
import { verifySecrets, formatSecretsDiagnostic, isIgnoredByGit } from "../secrets.js";
import type { CheckOptions, PegasContract } from "../types.js";
import {
  DIAGNOSTIC_CODES,
  contractDiagnostics,
  diagnosticsFromErrors,
  type PegasDiagnostic,
} from "../diagnostics.js";

/**
 * pegas check — рид-онли аудит репозитория:
 * контракт + secrets-паритет + git-гигиена. Ничего не пишет на диск.
 */
export interface RepoAuditResult {
  valid: boolean;
  hasErrors: boolean;
  hasWarnings: boolean;
  projectRoot: string;
  contractExists: boolean;
  contractIssues: ContractValidationIssue[];
  contract?: PegasContract;
  secretsCheck?: import("../secrets.js").SecretsCheckResult;
  gitignoreIssues: string[];
  /** Свежесть AGENTS.md-блока против канона установленного пегаса (детектор, не мутатор). */
  artifactIssues: string[];
  /**
   * Dev-конфигурация Next.js: покрытие доменов шлюза в `allowedDevOrigins`
   * (issue #28). Предупреждения, не ошибки: на валидность контракта не влияют.
   */
  nextjsIssues: string[];
  /** Детали аудита Next.js для машиночитаемого вывода (--json); null, если аудит не сработал. */
  nextjsAudit?: NextjsAuditFinding | null;
  /**
   * Доктрина: ветвления по среде в коде (NODE_ENV/PEGAS_ENV/PEGAS_SCENARIO,
   * PORT/HOST/APP_DOMAIN/CLIENT_ORIGINS). Предупреждения, не ошибки.
   */
  envBranchIssues: string[];
  /** Детали аудита ветвлений для машиночитаемого вывода (--json); null, если аудит не сработал. */
  envBranchAudit?: EnvBranchFinding | null;
  errors: string[];
  warnings: string[];
  /** Машинные диагностики единого формата (issue #18). */
  diagnostics: PegasDiagnostic[];
}

/**
 * Dev-домены сценария `development` из контракта — все сервисы, без дублей.
 * Пустой массив, если контракта нет: аудитор Next.js трактует его как
 * «проект не публикует dev-сервисы на доменах шлюза» и молчит.
 */
function collectDevelopmentDomains(contract: PegasContract | undefined): string[] {
  const out: string[] = [];
  if (!contract || typeof contract !== "object") return out;
  const services = contract.services && typeof contract.services === "object" ? contract.services : {};
  for (const svc of Object.values(services)) {
    if (!svc || typeof svc !== "object") continue;
    for (const domain of getEnvironmentDomains(svc, "development")) {
      if (typeof domain === "string" && domain && !out.includes(domain)) out.push(domain);
    }
  }
  return out;
}


/** Образы с бинарным протоколом: без protocol pegas молча выдаст http:// (issue #16). */
const BINARY_PROTOCOL_IMAGE = /^(mysql|mariadb|mongo|mongodb|rabbitmq|nats|memcached|cassandra|kafka|zookeeper)/i;

function auditProtocols(contract: PegasContract): string[] {
  const out: string[] = [];
  for (const [name, svc] of Object.entries(contract.services ?? {})) {
    for (const scenario of contract.scenarios ?? []) {
      const image = svc.image?.[scenario];
      if (!image || svc.protocol?.[scenario]) continue;
      const base = image.split("@")[0].replace(/:[^/]*$/, "").split("/").pop() ?? "";
      if (!BINARY_PROTOCOL_IMAGE.test(base)) continue;
      const field = contract.scenarios.length > 1 ? `services.${name}.${scenario}.protocol` : `services.${name}.protocol`;
      out.push(
        `${field}: образ ${image} использует не-HTTP протокол; без protocol адрес pegas://${name} будет http://. Укажите схему (mysql, mongodb, amqp...).`
      );
    }
  }
  return out;
}

export async function auditRepository(
  cwd = process.cwd(),
  options?: { envFile?: string; ci?: boolean }
): Promise<RepoAuditResult> {
  const projectRoot = path.resolve(cwd);
  const errors: string[] = [];
  const warnings: string[] = [];
  const gitignoreIssues: string[] = [];

  // 1. Контракт: существование + валидация
  const contractPath = path.join(projectRoot, "pegas.json");
  let contractExists = false;
  let contract: PegasContract | undefined;
  let contractIssues: ContractValidationIssue[] = [];
  let contractParseError: string | null = null;

  try {
    const raw = await fs.readFile(contractPath, "utf-8");
    contractExists = true;
    try {
      const parsed = JSON.parse(raw);
      contract = parsed;
      contractIssues = validatePegasContract(parsed);
      if (!contractIssues.length && contract) {
        for (const [name, service] of Object.entries(contract.services)) {
          for (const [scenario, settings] of Object.entries(service.systemd ?? {})) {
            if (!settings) continue;
            try { await prepareSystemdPlan(projectRoot, settings); }
            catch { errors.push(`services.${name}.systemd.${scenario}: проверьте исполняемые файлы и рабочий каталог.`); }
          }
        }
      }
      warnings.push(...auditProtocols(parsed));
      for (const issue of contractIssues) {
        errors.push(`Контракт, "${issue.path}": ${issue.message}`);
      }
    } catch (parseErr: any) {
      contractParseError = parseErr?.message ?? String(parseErr);
      errors.push(`Не удалось разобрать pegas.json: ${contractParseError}`);
    }
  } catch {
    contractExists = false;
    errors.push(
      "pegas.json не найден. Напишите контракт по схеме https://netrunner714.ru/pegas/schemas/pegas.json (контекст для агента: pegas llms)."
    );
  }

  // 2. Secrets-паритет: services.*.secrets ↔ .env (если существует, в CI опционален)
  const secretsCheck = await verifySecrets(projectRoot, contract, {
    envFile: options?.envFile,
    ci: options?.ci,
  });
  if (!secretsCheck.valid) {
    errors.push(...secretsCheck.errors);
  }
  warnings.push(...secretsCheck.warnings);

  // 3. Git-гигиена: .pegas и env-маска в .gitignore (.env* + !.env.example)
  if (!isIgnoredByGit(projectRoot, ".pegas")) {
    gitignoreIssues.push("Каталог .pegas должен быть в .gitignore (рантайм-каталог проекта).");
    warnings.push(".pegas отсутствует в .gitignore.");
  }
  if (!isIgnoredByGit(projectRoot, ".env")) {
    gitignoreIssues.push("Файл .env должен быть в .gitignore (секреты не коммитятся).");
    warnings.push(".env отсутствует в .gitignore.");
  }
  // Шаблон секретов обязан коммититься: маска .env* без !.env.example прячет его — баг.
  try {
    await fs.access(path.join(projectRoot, ".env.example"));
    if (isIgnoredByGit(projectRoot, ".env.example")) {
      gitignoreIssues.push("Файл .env.example игнорируется git (шаблон секретов обязан быть в git): добавьте !.env.example после .env*.");
      warnings.push(".env.example исключён из git (!.env.example отсутствует).");
    }
  } catch {}
  // Легаси-конфиги шлюза в репо: Caddyfile/Caddyfile.* — маршруты обязан описывать
  // контракт (domains), файлы обратного прокси в репо — рассинхрон с pegas.json.
  // НО: Caddyfile, который Dockerfile копирует внутрь образа (COPY/ADD), — контейнерная
  // статика (file_server), а не конфиг шлюза: не алертим.
  {
    const dockerReferenced = new Set<string>();
    const skip = new Set(["node_modules", ".pegas", ".git", "dist", "build", ".next", ".cache"]);
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 3) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!skip.has(e.name)) await walk(path.join(dir, e.name), depth + 1);
        } else if (/^Caddyfile(\..+)?$/i.test(e.name) || e.name === "caddy.json") {
          const rel = path.relative(projectRoot, path.join(dir, e.name)).replace(/\\/g, "/");
          foundCaddy.push(rel);
        } else if (/^Dockerfile(\..+)?$/i.test(e.name)) {
          // COPY/ADD <src>, ссылающийся на Caddyfile: файл уходит внутрь образа
          try {
            const text = await fs.readFile(path.join(dir, e.name), "utf-8");
            for (const line of text.split("\n")) {
              const m = line.match(/^\s*(COPY|ADD)\s+(\S+)/i);
              if (m && /Caddyfile/i.test(m[2])) {
                dockerReferenced.add(path.join(path.relative(projectRoot, dir), m[2]).replace(/\\/g, "/"));
              }
            }
          } catch {}
        }
      }
    };
    const foundCaddy: string[] = [];
    await walk(projectRoot, 0);
    const legacy = foundCaddy.filter((f) => {
      if (dockerReferenced.has(f)) return false;
      const base = f.split("/").pop() ?? f;
      for (const ref of dockerReferenced) {
        const refBase = ref.split("/").pop() ?? ref;
        if (refBase === base) return false;
      }
      return true;
    });
    if (legacy.length > 0) {
      const list = legacy.join(", ");
      gitignoreIssues.push(
        "Caddyfile в репо: " + list + " — маршруты объявляются в pegas.json (services.<name>.domains); конфиг обратного прокси в репо рассинхронизируется с контрактом. Удалите файл или перенесите правила в контракт."
      );
      warnings.push("Легаси-конфиг шлюза в репо: " + list + " (объявите домены через pegas.json).");
    }
  }
  // 4. Свежесть артефактов: AGENTS.md-блок против канона установленного CLI
  let artifactIssues: string[] = [];
  try {
    const { auditProjectArtifacts } = await import("./init.js");
    artifactIssues = await auditProjectArtifacts(projectRoot);
    warnings.push(...artifactIssues);
  } catch {
    // init.js недоступен — аудит артефактов пропускается тихо (не блокирует чек)
  }

  // 5. Next.js: allowedDevOrigins против dev-доменов шлюза (issue #28).
  // Предупреждение, не ошибка: контракт от этого не становится невалидным.
  // Без контракта dev-домены неизвестны — передаём undefined, и аудитор
  // проверяет канонические формы <project>.localhost / <svc>.<project>.localhost.
  const nextjsIssues: string[] = [];
  let nextjsAudit: NextjsAuditFinding | null = null;
  try {
    const devDomains = contract ? collectDevelopmentDomains(contract) : undefined;
    nextjsAudit = await auditNextjsDevOrigins(projectRoot, { devDomains });
    if (nextjsAudit.warning) nextjsIssues.push(nextjsAudit.warning);
    else if (nextjsAudit.hint) nextjsIssues.push(nextjsAudit.hint);
    warnings.push(...nextjsIssues);
  } catch {
    // аудит Next.js не обязан ронять check: пропускаем тихо
  }

  // 6. Доктрина: ветвления по среде в коде. Предупреждение, не ошибка:
  // сценарий — флаг запуска, код читает готовые значения через runtime.
  const envBranchIssues: string[] = [];
  let envBranchAudit: EnvBranchFinding | null = null;
  try {
    envBranchAudit = await auditEnvBranches(projectRoot);
    if (envBranchAudit.warning) envBranchIssues.push(envBranchAudit.warning);
    warnings.push(...envBranchIssues);
  } catch {
    // детектор не обязан ронять check: пропускаем тихо
  }

  // issue #18: единый формат диагностик для check --json.
  const diagnostics: PegasDiagnostic[] = [];
  if (!contractExists) {
    diagnostics.push({
      code: DIAGNOSTIC_CODES.contractFileMissing,
      stage: "contract",
      message: "pegas.json не найден в корне проекта.",
      path: "pegas.json",
    });
  } else if (contractParseError !== null) {
    diagnostics.push({
      code: DIAGNOSTIC_CODES.contractParseFailed,
      stage: "contract",
      message: `Не удалось разобрать pegas.json: ${contractParseError}`,
      path: "pegas.json",
    });
  } else {
    diagnostics.push(...contractDiagnostics(contractIssues));
  }
  if (!secretsCheck.valid) {
    diagnostics.push(...diagnosticsFromErrors(secretsCheck.errors, DIAGNOSTIC_CODES.secretsInvalid, "secrets"));
  }

  const hasErrors = errors.length > 0;
  const hasWarnings = warnings.length > 0;
  const valid = !hasErrors;

  return {
    valid,
    hasErrors,
    hasWarnings,
    projectRoot,
    contractExists,
    contractIssues,
    contract,
    secretsCheck,
    gitignoreIssues,
    artifactIssues,
    nextjsIssues,
    nextjsAudit,
    envBranchIssues,
    envBranchAudit,
    errors,
    warnings,
    diagnostics,
  };
}

export async function handleCheck(options: CheckOptions = {}): Promise<void> {
  const cwd = options.cwd || process.cwd();
  const isJson = options.json ?? false;

  const result = await auditRepository(cwd, { ci: options.ci });

  const gateway = result.contractIssues.some(issue => issue.path === "gateway") ? null : await gatewayReport();
  if (isJson) {
    console.log(JSON.stringify({ ...result, gateway }, null, 2));
    if (!result.valid && !options.noExit) {
      process.exit(1);
    }
    return;
  }

  console.log(`\n🔍 Pegas Audit — ${result.projectRoot}\n`);
  if (gateway) console.log(`  Gateway: ${JSON.stringify(gateway)}`);

  // 1. Контракт
  if (result.contractExists && result.contractIssues.length === 0) {
    const svcCount = Object.keys(result.contract?.services || {}).length;
    console.log(`  ✔ Контракт: pegas.json валиден (${svcCount} сервис(ов), сценарии: ${result.contract?.scenarios.join(", ")})`);
  } else if (!result.contractExists) {
    console.log(`  ❌ Контракт: pegas.json отсутствует`);
  } else {
    console.log(`  ❌ Контракт: ${result.contractIssues.length} проблем(ы):`);
    for (const issue of result.contractIssues) {
      console.log(`     - [${issue.path}] ${issue.message}`);
    }
  }

  // 2. Секреты
  if (result.secretsCheck) {
    const diag = formatSecretsDiagnostic(result.secretsCheck);
    console.log(`\n  ${diag.split("\n").join("\n  ")}`);
  }

  // 3. Git-гигиена
  if (result.gitignoreIssues.length > 0) {
    console.log(`\n  ⚠️  Git-гигиена:`);
    for (const gi of result.gitignoreIssues) {
      console.log(`     - ${gi}`);
    }
  }
  // 4. Свежесть артефактов (AGENTS.md)
  if (result.artifactIssues.length > 0) {
    console.log(`\n  ⚠️  Артефакты Pegas (pegas init обновит идемпотентно):`);
    for (const ai of result.artifactIssues) {
      console.log(`     - ${ai}`);
    }
  }
  // 5. Next.js: allowedDevOrigins против доменов шлюза (issue #28)
  if (result.nextjsIssues.length > 0) {
    console.log(`\n  ⚠️  Next.js (dev-ресурсы на доменах шлюза):`);
    for (const ni of result.nextjsIssues) {
      console.log(`     - ${ni}`);
    }
  }
  // 6. Доктрина: ветвления по среде в коде
  if (result.envBranchIssues.length > 0) {
    console.log(`\n  ⚠️  Доктрина (сценарий — флаг запуска, а не ветвление в коде):`);
    for (const ei of result.envBranchIssues) {
      console.log(`     - ${ei.split("\n").join("\n       ")}`);
    }
  }

  console.log("");
  if (result.valid && !result.hasWarnings) {
    console.log(`✨ Репозиторий полностью соответствует стандарту Pegas.\n`);
  } else if (result.valid) {
    console.log(`✅ Контракт и секреты валидны; предложений по гигиене: ${result.warnings.length}.\n`);
  } else {
    console.error(`❌ Аудит не пройден: ${result.errors.length} ошибок(и). Исправьте перед деплоем.\n`);
    if (!options.noExit) {
      process.exit(1);
    }
  }
}