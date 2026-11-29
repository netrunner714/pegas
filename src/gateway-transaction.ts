import fs from "node:fs/promises";
import { writeRouteFileAtomically } from "./route-merge.js";
import { validateCaddyConfig, reloadCaddyConfig } from "./docker.js";

/**
 * Транзакция route-файла шлюза (issue #14).
 *
 * Порядок: подготовить новое содержимое → атомарно заменить файл → validate →
 * reload. Любой сбой после записи откатывает файл к предыдущей рабочей версии;
 * при сбое reload — повторно применяет прежнюю конфигурацию. Вызывающий код
 * обязан сообщать об ошибке, а не считать операцию успешной.
 */

export interface GatewayFileTransactionOptions {
  gatewayDir: string;
  filePath: string;
  /** null — удалить route-файл (у сценария не осталось блоков). */
  nextContent: string | null;
  skipReload?: boolean;
}

export interface GatewayFileTransactionResult {
  success: boolean;
  stage?: "write" | "validate" | "reload";
  error?: string;
  /** Была ли восстановлена предыдущая версия файла. */
  restored: boolean;
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

async function restoreFile(filePath: string, previous: string | null): Promise<void> {
  if (previous === null) {
    await fs.rm(filePath, { force: true });
    return;
  }
  await writeRouteFileAtomically(filePath, previous);
}

export async function applyGatewayFileTransaction(
  options: GatewayFileTransactionOptions
): Promise<GatewayFileTransactionResult> {
  const previous = await readIfExists(options.filePath);

  try {
    if (options.nextContent === null) {
      await fs.rm(options.filePath, { force: true });
    } else {
      await writeRouteFileAtomically(options.filePath, options.nextContent);
    }
  } catch (error: any) {
    return { success: false, stage: "write", error: error?.message ?? String(error), restored: false };
  }

  if (options.skipReload) return { success: true, restored: false };

  const validation = await validateCaddyConfig(options.gatewayDir);
  if (!validation.success) {
    await restoreFile(options.filePath, previous).catch(() => {});
    return {
      success: false,
      stage: "validate",
      error: validation.stderr || validation.stdout || "Caddy validation failed",
      restored: true,
    };
  }

  const reload = await reloadCaddyConfig(options.gatewayDir);
  if (!reload.success) {
    await restoreFile(options.filePath, previous).catch(() => {});
    // Прежняя конфигурация должна вернуться и в работающий Caddy — best effort.
    await reloadCaddyConfig(options.gatewayDir).catch(() => undefined as any);
    return {
      success: false,
      stage: "reload",
      error: reload.stderr || reload.stdout || "Caddy reload failed",
      restored: true,
    };
  }

  return { success: true, restored: false };
}
