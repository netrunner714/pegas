import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/**
 * Fingerprint содержимого build context (issue #7).
 *
 * Тег образа и manifest-hash раньше зависели только от декларации сервиса:
 * правка исходников не меняла fingerprint, и deploy мог переиспользовать
 * прежний образ. Здесь контекст обходится детерминированно, а содержимое
 * файлов входит в хэш.
 *
 * Учитываются правила .dockerignore (последнее совпадение побеждает, `!` —
 * re-include). Симлинки не разыменовываются: в хэш идёт цель ссылки.
 */

interface IgnoreRule {
  regex: RegExp;
  negate: boolean;
}

function globToRegex(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        source += ".*";
        i += 1;
        if (pattern[i + 1] === "/") i += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp("^" + source + "$");
}

function parseDockerignore(contextDir: string): IgnoreRule[] {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(contextDir, ".dockerignore"), "utf8");
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negate = trimmed.startsWith("!");
    let pattern = negate ? trimmed.slice(1) : trimmed;
    pattern = pattern.replace(/^\/+/, "").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!pattern) continue;
    rules.push({ regex: globToRegex(pattern), negate });
  }
  return rules;
}

function isIgnored(rules: IgnoreRule[], relPath: string): boolean {
  let ignored = false;
  const base = relPath.split("/").pop() ?? relPath;
  for (const rule of rules) {
    // Паттерн без слэша Docker сопоставляет с именем на любом уровне вложенности.
    const candidate = rule.regex.source.includes("/") ? relPath : base;
    if (rule.regex.test(candidate)) ignored = !rule.negate;
  }
  return ignored;
}

const ALWAYS_IGNORED = new Set([".git", "node_modules", ".pegas"]);

function hashDirectory(root: string, rules: IgnoreRule[]): string {
  const digest = createHash("sha256");
  const entries: string[] = [];

  const walk = (dir: string, rel: string): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      // Нечитаемый каталог не должен ронять deploy; Docker всё равно сообщит
      // о проблеме при сборке. Помечаем его, чтобы fingerprint был стабилен.
      entries.push((rel || ".") + "\\0unreadable-dir");
      return;
    }
    for (const entry of dirents) {
      if (ALWAYS_IGNORED.has(entry.name)) continue;
      const relPath = rel ? rel + "/" + entry.name : entry.name;
      if (isIgnored(rules, relPath)) continue;
      const absPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        entries.push(relPath + "\0symlink\0" + fs.readlinkSync(absPath));
        continue;
      }
      if (entry.isDirectory()) {
        walk(absPath, relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(absPath);
        const fileHash = createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
        entries.push(relPath + "\0" + stat.size + "\0" + fileHash);
      } catch {
        entries.push(relPath + "\0unreadable-file");
      }
    }
  };

  walk(root, "");
  entries.sort();
  for (const entry of entries) digest.update(entry).update("\n");
  return digest.digest("hex");
}

export interface BuildFingerprintOptions {
  /** Dockerfile относительно контекста (compose-семантика). */
  dockerfile?: string;
}

/**
 * Хэш содержимого build context. Dockerfile и .dockerignore входят в контекст
 * и хэшируются как обычные файлы; отсутствие Dockerfile — тоже различимое
 * состояние (маркер), а не тихая ошибка.
 */
export function computeBuildContextFingerprint(contextDir: string, options: BuildFingerprintOptions = {}): string {
  const dockerfilePath = path.resolve(contextDir, options.dockerfile ?? "Dockerfile");
  const digest = createHash("sha256");
  digest.update(hashDirectory(contextDir, parseDockerignore(contextDir)));
  try {
    digest.update("\0dockerfile\0").update(fs.readFileSync(dockerfilePath));
  } catch {
    digest.update("\0dockerfile-missing\0").update(path.relative(contextDir, dockerfilePath));
  }
  return digest.digest("hex");
}