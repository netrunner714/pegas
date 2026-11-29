import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ROOT_CONTRACT_FIELDS,
  GATEWAY_CONTRACT_FIELDS,
  SCENARIO_FIELDS,
  SERVICE_CONTRACT_EXTRA_FIELDS,
} from "./contract.js";
import { COMMANDS, GLOBAL_OPTIONS } from "./help.js";

/**
 * issue #19: conformance документации и реализации.
 *
 * 1. Каждое документированное поле контракта существует в коде и наоборот.
 * 2. Каждая команда/флаг из публичных примеров объявлены в help.ts.
 * Документация считается частью контракта: расхождение валит CI.
 */

const repoRoot = path.resolve(import.meta.dir, "..");

function readDoc(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf-8");
}

/** Поля markdown-таблицы (первый столбец в backticks) внутри раздела. */
function sectionFields(markdown: string, heading: string): string[] {
  const start = markdown.indexOf(heading);
  if (start < 0) throw new Error(`Раздел "${heading}" не найден в contract.md`);
  const rest = markdown.slice(start + heading.length);
  const end = rest.indexOf("\n## ");
  const body = end >= 0 ? rest.slice(0, end) : rest;
  return [...body.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]);
}

function walkMarkdown(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "internal") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(abs, out);
    else if (entry.name.endsWith(".md")) out.push(abs);
  }
  return out;
}

describe("issue #19: поля контракта в документации совпадают с кодом", () => {
  const contractDoc = readDoc("docs/reference/contract.md");

  it("корневые поля", () => {
    expect(sectionFields(contractDoc, "## Корневые поля").sort()).toEqual([...ROOT_CONTRACT_FIELDS].sort());
  });

  it("поля gateway.<scenario>", () => {
    expect(sectionFields(contractDoc, "## Секция `gateway.<scenario>`").sort()).toEqual([...GATEWAY_CONTRACT_FIELDS].sort());
  });

  it("поля сервиса", () => {
    const expected = [...SCENARIO_FIELDS, ...SERVICE_CONTRACT_EXTRA_FIELDS].sort();
    expect(sectionFields(contractDoc, "## Поля сервиса (`services.<name>`)").sort()).toEqual(expected);
  });
});

describe("issue #19: примеры CLI в публичной документации валидны", () => {
  const commandMap = new Map(COMMANDS.map((command) => [command.name, command]));
  const globalFlags = new Set<string>();
  for (const option of GLOBAL_OPTIONS) {
    globalFlags.add(option.name);
    if (option.short) globalFlags.add(option.short);
  }

  it("каждая команда и флаг из примеров объявлены в help.ts", () => {
    const files = [
      path.join(repoRoot, "README.md"),
      ...walkMarkdown(path.join(repoRoot, "docs")),
    ];
    const violations: string[] = [];
    const invocation = /(?:^|[\s`"'$])(?:(?:npx|bunx)\s+)?(?:@netrunner714\/)?pegas\s+([a-z][a-z0-9-]*)([^\n`]*)/gm;

    for (const file of files) {
      const relative = path.relative(repoRoot, file);
      const text = fs.readFileSync(file, "utf-8");
      for (const match of text.matchAll(invocation)) {
        const commandName = match[1];
        const rest = match[2];
        const command = commandMap.get(commandName);
        if (!command) {
          violations.push(`${relative}: неизвестная команда "${commandName}"`);
          continue;
        }
        const allowed = new Set(globalFlags);
        for (const option of command.options ?? []) {
          allowed.add(option.name);
          if (option.short) allowed.add(option.short);
        }
        for (const flag of rest.matchAll(/(?:^|\s)--([a-z0-9-]+)/g)) {
          if (!allowed.has(flag[1])) violations.push(`${relative}: pegas ${commandName} --${flag[1]} не объявлен`);
        }
        for (const flag of rest.matchAll(/(?:^|\s)-([a-zA-Z])(?=\s|$)/g)) {
          if (!allowed.has(flag[1])) violations.push(`${relative}: pegas ${commandName} -${flag[1]} не объявлен`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});