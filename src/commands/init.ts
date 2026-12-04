import fs from "node:fs/promises";
import path from "node:path";
import type { InitOptions } from "../types.js";

/**
 * pegas init — тонкий детерминированный scaffolder, «первое касание»:
 * AGENTS-блок, .pegas/, .gitignore. Контракт pegas.json не создаётся.
 */

/** Канонический блок правил Pegas для AGENTS.md (единый для всех репо). */
export const PEGAS_AGENT_RULES = `<!-- BEGIN:pegas-rules -->
## Pegas
- Проект работает на Pegas: L7-шлюз Caddy + контракт \`pegas.json\`. Контракт — единственный источник истины о топологии; docker-compose, Caddyfile и ручные CORS-списки не нужны.
- Полный контекст: \`bunx pegas llms\`, \`pegas --help\`, схема https://netrunner714.ru/pegas/schemas/pegas.json.
- \`pegas check\` — read-only аудит репозитория; \`pegas connect -s <scenario>\` объявляет маршруты; \`pegas deploy -s <scenario>\` поднимает docker-сервисы; \`pegas status\` показывает состояние.
- Сценарий — флаг запуска, не ветвление в коде. Топология и конфиг читаются через \`@netrunner714/pegas/runtime\`: \`currentService()\`, \`services()\`, \`secret()\`, \`config()\` / \`optionalConfig()\`.
- Запрещены в коде \`process.env.PORT\`, \`APP_DOMAIN\`, \`CLIENT_ORIGINS\` и ветвления по \`NODE_ENV\`/\`PEGAS_ENV\`: значения приходят из SDK.
- Секреты: только имена в \`services.<name>.secrets\`, значения — в \`.env\`. Маска \`.env*\` в .gitignore, \`!.env.example\` коммитится.
- Значение \`pegas://<service>\` в env разворачивается во внутренний адрес; scheme выбирается по образу: redis, postgresql, http.
- Домены — только для HTTP-сервисов; не-HTTP наружу — \`ports\` + \`publicHost\`.
- Если код импортирует \`@netrunner714/pegas/runtime\`, пакет обязан быть в \`dependencies\`; иначе — в \`devDependencies\`.
- \`pegas init\` обслуживает AGENTS-блок, \`.pegas/\` и .gitignore; \`pegas.json\` не создаёт и не трогает.
<!-- END:pegas-rules -->`;

export const PEGAS_AGENT_RULES_MARKER_REGEX = /<!-- BEGIN:pegas-rules -->[\s\S]*?<!-- END:pegas-rules -->/;

/** Идемпотентное дополнение .gitignore (только отсутствующие строки). */
export async function setupGitignore(projectDir: string, dryRun = false): Promise<string | null> {
  const gitignorePath = path.join(projectDir, ".gitignore");
  const needed = [".pegas", ".env*", "!.env.example"];
  const covers = (existing: string[], entry: string): boolean => {
    if (entry === "!.env.example") {
      return existing.some((l) => l === "!.env.example" || l === "!.env*");
    }
    if (entry === ".env*") {
      const exact = existing.some((l) => l === ".env*" || l === ".env.*" || l.startsWith(".env*."));
      const pair = existing.includes(".env") && existing.includes(".env.*");
      return exact || pair;
    }
    return existing.includes(entry) || existing.includes(entry + "/");
  };
  try {
    const content = await fs.readFile(gitignorePath, "utf-8");
    const lines = content.split("\n").map((line) => line.trim());
    const toAdd = needed.filter((entry) => !covers(lines, entry));
    if (toAdd.length === 0) return null;
    const suffix = toAdd.join("\n") + "\n";
    const updated = content.endsWith("\n") ? `${content}${suffix}` : `${content}\n${suffix}`;
    if (!dryRun) await fs.writeFile(gitignorePath, updated, "utf-8");
    return `Добавлена запись ${toAdd.join(", ")} в .gitignore`;
  } catch {
    if (!dryRun) await fs.writeFile(gitignorePath, `${needed.join("\n")}\n`, "utf-8");
    return `Создан .gitignore с записями ${needed.join(", ")}`;
  }
}

/** Идемпотентный маркер-блок правил Pegas в AGENTS.md. */
export async function setupAgentsMd(projectDir: string, dryRun = false): Promise<string | null> {
  const agentsPath = path.join(projectDir, "AGENTS.md");
  const regex = PEGAS_AGENT_RULES_MARKER_REGEX;
  try {
    const content = await fs.readFile(agentsPath, "utf-8");
    if (regex.test(content)) {
      const updated = content.replace(regex, PEGAS_AGENT_RULES);
      if (updated === content) return null;
      const withNl = updated.endsWith("\n") ? updated : updated + "\n";
      if (!dryRun) await fs.writeFile(agentsPath, withNl, "utf-8");
      return "Обновлен блок правил Pegas в AGENTS.md";
    }
    const trimmed = content.trimEnd();
    const updated = trimmed.length > 0 ? `${trimmed}\n\n${PEGAS_AGENT_RULES}\n` : `${PEGAS_AGENT_RULES}\n`;
    if (!dryRun) await fs.writeFile(agentsPath, updated, "utf-8");
    return "Добавлен блок правил Pegas в AGENTS.md";
  } catch {
    if (!dryRun) await fs.writeFile(agentsPath, `${PEGAS_AGENT_RULES}\n`, "utf-8");
    return "Создан AGENTS.md с правилами Pegas";
  }
}

/** Создаёт .pegas/ (рантайм-каталог проекта, гитигнорится). */
export async function setupPegasDir(projectDir: string, dryRun = false): Promise<string | null> {
  const dir = path.join(projectDir, ".pegas");
  try {
    await fs.access(dir);
    return null;
  } catch {}
  if (!dryRun) await fs.mkdir(dir, { recursive: true });
  return "Создан каталог .pegas/";
}

export async function handleInit(options: InitOptions = {}): Promise<void> {
  const isJson = options.json ?? false;
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const dryRun = options.dryRun ?? false;

  const actions: string[] = [];
  const a1 = await setupGitignore(cwd, dryRun);
  if (a1) actions.push(a1);
  const a2 = await setupAgentsMd(cwd, dryRun);
  if (a2) actions.push(a2);
  const a3 = await setupPegasDir(cwd, dryRun);
  if (a3) actions.push(a3);

  if (isJson) {
    console.log(JSON.stringify({ status: dryRun ? "dry-run" : "ok", actions }));
    return;
  }

  console.log(`\n🧰 Pegas init — первое касание (${dryRun ? "dry-run" : cwd})\n`);
  for (const action of actions) console.log(`  ✓ ${action}`);
  if (actions.length === 0) console.log(`  ℹ️ Всё уже на месте (идемпотентность)`);
  console.log(`\nЧто дальше:`);
  console.log(`  1. Напишите pegas.json по схеме https://netrunner714.ru/pegas/schemas/pegas.json`);
  console.log(`     (контекст для агента: bunx pegas llms; эталон — в пакете и на сайте)`);
  console.log(`  2. pegas check — проверьте контракт`);
  console.log(`  3. pegas connect + pegas deploy -s development — начать работу\n`);
}

/**
 * Свежесть артефактов репо: маркер-блок AGENTS.md обязан совпадать с каноном
 * установленного пегаса. Рассинхрон — признак обновления зависимости без init.
 */
export async function auditProjectArtifacts(projectDir: string): Promise<string[]> {
  const issues: string[] = [];
  const fs = await import("node:fs/promises");
  const path = await import("node:path");

  const agentsPath = path.join(projectDir, "AGENTS.md");
  try {
    const raw = await fs.readFile(agentsPath, "utf-8");
    const match = raw.match(PEGAS_AGENT_RULES_MARKER_REGEX);
    if (!match) {
      issues.push("AGENTS.md: маркер-блок pegas-rules не найден (pegas init добавит).");
    } else if (match[0] !== PEGAS_AGENT_RULES) {
      issues.push("AGENTS.md: блок правил Pegas устарел — pegas init обновит (зависимость обновлялась без init).");
    }
  } catch {
    const { isIgnoredByGit } = await import("../secrets.js");
    if (!isIgnoredByGit(projectDir, "AGENTS.md")) {
      issues.push("AGENTS.md: файла нет — pegas init создаст с блоком правил Pegas.");
    }
  }

  return issues;
}
