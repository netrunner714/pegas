/**
 * Runtime SDK Pegas (столп 6 RFC v3): типизированный доступ к контексту
 * оркестрации из кода приложения. Транспорт — env PEGAS_CONTEXT (инжектируется
 * в каждый контейнер pegas-манифестом) либо файл .pegas/context.json
 * (host-сервисы, локальный запуск). Ноль зависимостей.
 *
 *   import { currentService, services, getContext } from "@netrunner714/pegas/runtime";
 *
 * Вычисления (internalUrl, url, rootDomain) — та же семантика, что pegas://
 * в env-контракте: единственный источник истины.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { cookieRootDomainOf } from "./public-suffix.js";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

/** Контекст одного сервиса сценария (см. buildSdkContext в runtime-compose). */
export interface SdkServiceInfo {
  driver: "docker" | "bun" | "systemd";
  port?: number;
  alias?: string;
  scheme: string;
  internalUrl?: string;
  domains?: string[];
  url?: string;
}

/** Контекст проекта для текущего сценария. */
export interface SdkContext {
  project: string;
  projectId: string;
  scenario: string;
  service: string;
  services: Record<string, SdkServiceInfo>;
  /** Несекретный конфиг текущего сервиса из services.<name>.env контракта, уже развёрнутый по сценарию. */
  env?: Record<string, string>;
}

/** Информация о текущем сервисе — собственный port, домены и их производные. */
export interface CurrentService {
  name: string;
  scenario: string;
  port?: number;
  domains: string[];
  /** Первый домен с https:// (актуальная публичная ссылка). */
  url?: string;
  /**
   * Корень домена для cookie: базовый registrable-домен первого домена.
   * "localhost" в dev, ".example.com" в prod.
   */
  rootDomain: string;
}

let cached: SdkContext | undefined;
let egressDispatcher: { proxyUrl: string; dispatcher: Dispatcher } | undefined;

/** Сброс кэша (только для тестов: контекст инжектится один раз за жизнь процесса). */
export function _resetForTests(): void {
  cached = undefined;
  egressDispatcher = undefined;
}

/** Ошибка запуска SDK вне pegas-оркестрации — с инструкцией, что делать. */
export class PegasRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PegasRuntimeError";
  }
}

function parseContext(raw: string, source: string): SdkContext {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PegasRuntimeError(source + " содержит невалидный JSON.");
  }
  const ctx = parsed as SdkContext;
  if (!ctx || typeof ctx !== "object" || typeof ctx.service !== "string" || !ctx.services) {
    throw new PegasRuntimeError(source + " не выглядит контекстом Pegas (нет service/services).");
  }
  return ctx;
}

/**
 * Загружает контекст один раз и кэширует: env PEGAS_CONTEXT приоритетнее,
 * затем .pegas/context.json относительно cwd или модуля.
 */
export function getContext(): SdkContext {
  if (cached) return cached;
  const fromEnv = process.env.PEGAS_CONTEXT;
  if (fromEnv) {
    cached = parseContext(fromEnv, "PEGAS_CONTEXT");
    return cached;
  }
  const requestedService = process.env.PEGAS_SERVICE?.trim();
  if (requestedService && !/^[a-z0-9][a-z0-9_-]*$/.test(requestedService)) {
    throw new PegasRuntimeError(
      `PEGAS_SERVICE "${requestedService}" не похож на имя сервиса: [a-z0-9][a-z0-9_-]*.`
    );
  }

  const pegasDirs = [
    path.join(process.cwd(), ".pegas"),
    path.join(fileURLToPath(new URL(".", import.meta.url)), ".pegas"),
  ];

  // issue #15: несколько host-сервисов получают собственные context.<service>.json;
  // PEGAS_SERVICE выбирает нужный, а не первый из списка.
  if (requestedService) {
    for (const dir of pegasDirs) {
      const file = path.join(dir, `context.${requestedService}.json`);
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      cached = parseContext(raw, file);
      return cached;
    }
  }

  const candidates = pegasDirs.map((dir) => path.join(dir, "context.json"));
  for (const file of candidates) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const parsed = parseContext(raw, file);
    if (requestedService) {
      if (!parsed.services[requestedService]) {
        throw new PegasRuntimeError(
          `PEGAS_SERVICE "${requestedService}" отсутствует в контексте ${file}. Доступны: ${Object.keys(parsed.services).join(", ")}.`
        );
      }
      cached = { ...parsed, service: requestedService };
      return cached;
    }
    cached = parsed;
    return cached;
  }
  throw new PegasRuntimeError(
    "Контекст Pegas не найден: нет env PEGAS_CONTEXT и файла .pegas/context.json. " +
      "Код исполняется вне pegas-оркестрации — запустите сервис через pegas (deploy/dev) или добавьте PEGAS_CONTEXT."
  );
}

/** Карта всех сервисов текущего сценария: name → адреса. */
export function services(): Record<string, SdkServiceInfo> {
  return getContext().services;
}

/**
 * Текущий сервис: port для listen, rootDomain для cookie.
 * Генерирует ошибку с подсказкой, если контекст не инжектирован.
 */
export function currentService(): CurrentService {
  const ctx = getContext();
  const info = ctx.services[ctx.service];
  if (!info) {
    throw new PegasRuntimeError(
      'Сервис "' + ctx.service + '" отсутствует в PEGAS_CONTEXT.services — контракт изменён после генерации манифеста?'
    );
  }
  const explicitCookieDomain = process.env.PEGAS_COOKIE_DOMAIN?.trim();
  return {
    name: ctx.service,
    scenario: ctx.scenario,
    port: info.port,
    domains: info.domains ?? [],
    url: info.url,
    // issue #17: встроенный PSL не покрывает экзотические зоны; явный домен
    // всегда приоритетнее автоматического вычисления.
    rootDomain: explicitCookieDomain || rootDomainOf(info.domains?.[0] ?? "localhost"),
  };
}

/**
 * Корень домена для cookie с учётом встроенного PSL (issue #17):
 * ".example.co.uk" от "app.example.co.uk", "example.com" от "app.example.com",
 * "localhost" и зарезервированные зоны — host-only. Экзотические зоны можно
 * переопределить через PEGAS_COOKIE_DOMAIN.
 */
export function rootDomainOf(domain: string): string {
  return cookieRootDomainOf(domain);
}

/** Опциональный секрет: string | undefined без ошибки — для секретов, осознанно
 * не заданных в части сценариев (например, интеграции, выключенные в dev).
 * Обязательность проверяет приложение своей логикой валидации.
 */
export function optionalSecret(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** Читает секрет из env с понятной ошибкой (список ожидаемых — в PEGAS_SECRETS). */
export function secret(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    const expected = process.env.PEGAS_SECRETS;
    throw new PegasRuntimeError(
      'Секрет "' + name + '" не задан.' +
        (expected ? " Ожидались: " + expected + "." : " Проверьте .pegas или CI-хранилище.")
    );
  }
  return value;
}

/**
 * Типизированный доступ к несекретному конфигу из services.<name>.env контракта.
 * Источник — PEGAS_CONTEXT.env (уже развёрнут по сценарию, pegas:// — во внутренний
 * адрес); для старых манифестов без env в контексте — фолбэк на process.env,
 * куда манифест тоже инжектит env-карту. Секреты через config() не читают.
 */
export function optionalConfig(name: string): string | undefined {
  try {
    const ctx = getContext();
    if (ctx.env !== undefined) {
      const v = ctx.env[name];
      return v === undefined || v === "" ? undefined : v;
    }
  } catch {
    // нет контекста — фолбэк на process.env ниже
  }
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** Читает несекретный конфиг с понятной ошибкой, если ключ не объявлен в контракте. */
export function config(name: string): string {
  const value = optionalConfig(name);
  if (value === undefined) {
    throw new PegasRuntimeError(
      'Конфиг "' + name + '" не задан. Объявите его в pegas.json (services.<сервис>.env) для текущего сценария.'
    );
  }
  return value;
}

/**
 * Исходящий прокси (issue #38): адрес задаётся несекретным конфигом
 * EGRESS_PROXY_URL из services.<сервис>.env контракта. Значения
 * direct/none/off (без учёта регистра) и отсутствие значения — прямой ход.
 * Любое другое значение обязано быть http(s) URL прокси; невалидное значение
 * — PegasRuntimeError без самого значения в тексте (в URL могут быть реквизиты).
 */
export function egressProxyUrl(): string | undefined {
  const raw = optionalConfig("EGRESS_PROXY_URL")?.trim();
  if (!raw) return undefined;
  if (["direct", "none", "off"].includes(raw.toLowerCase())) return undefined;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new PegasRuntimeError("EGRESS_PROXY_URL задан некорректно: ожидается direct или http(s) URL egress-прокси из pegas.json."); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new PegasRuntimeError("EGRESS_PROXY_URL: поддерживаются только http(s) прокси; значение из pegas.json не подходит.");
  return raw;
}

/**
 * fetch через egress-прокси Pegas (issue #38). Семантика:
 * - direct (нет EGRESS_PROXY_URL или direct/none/off): обычный global fetch,
 *   init передаётся как есть, включая Next.js cache/next;
 * - proxy на Node 26: undici ProxyAgent через dispatcher; недоступный прокси —
 *   ошибка запроса, скрытого переключения на direct нет;
 * - proxy на Bun: PegasRuntimeError (fail closed) — нативные proxy/dispatcher
 *   Bun 1.4.4 прокси не применяют и молча ходят напрямую, гарантировать
 *   маршрутизацию нельзя;
 * - Next.js-опции cache/next в proxy-режиме отбрасываются явно: undici их не
 *   принимает, кэширование/теги Next в этом режиме не действуют;
 * - адрес прокси нигде не логируется. Охват — только вызовы egressFetch:
 *   прочие HTTP-клиенты и SDK этот маршрут не получают автоматически.
 */
export async function egressFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const proxyUrl = egressProxyUrl();
  if (!proxyUrl) return fetch(input, init);
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    throw new PegasRuntimeError("EGRESS_PROXY_URL задан, но рантайм Bun не гарантирует ход через прокси (proxy/dispatcher игнорируются, запрос ушёл бы напрямую). Запустите этот код на Node 26 или отключите egress значением direct в pegas.json.");
  }
  if (!egressDispatcher || egressDispatcher.proxyUrl !== proxyUrl) {
    egressDispatcher = { proxyUrl, dispatcher: new ProxyAgent(proxyUrl) };
  }
  const { cache, next, ...rest } = init as RequestInit & { next?: unknown };
  void cache; void next;
  const undiciInit = { ...rest, dispatcher: egressDispatcher.dispatcher } as unknown as Parameters<typeof undiciFetch>[1];
  return undiciFetch(input as string, undiciInit) as unknown as Promise<Response>;
}