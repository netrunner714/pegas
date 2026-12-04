# pegas

> **Оркестратор окружений и L7 reverse-proxy на базе Caddy для Docker, спроектированный для ИИ-агентов.**
> Хостите сколько угодно сайтов и API на одном VPS: без конфликтов портов,
> с автоматическим Let's Encrypt SSL, строгой изоляцией секретов и hot-reload без даунтайма.
> Один декларативный контракт `pegas.json` заменяет docker-compose, Caddyfile и списки CORS-доменов.

[![npm version](https://img.shields.io/npm/v/@netrunner714/pegas.svg?color=cb3837)](https://www.npmjs.com/package/@netrunner714/pegas)
[![CI](https://github.com/netrunner714/pegas/actions/workflows/ci.yml/badge.svg)](https://github.com/netrunner714/pegas/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Bun](https://img.shields.io/badge/bun-%3E%3D1.4.4-black.svg)](package.json)

---

## Что такое Pegas

Pegas — это L7-шлюз и оркестратор локальной инфраструктуры. Он заменяет всю
инфраструктурную обвязку, которая обычно копится в репозитории:

| Что исчезает из репо | Чем заменяется |
|---|---|
| `docker-compose.yml` | манифест генерируется из `pegas.json` на каждый деплой (эфемерный, не хранится) |
| `Caddyfile`, конфиги обратного прокси | маршруты и TLS шлюз строит из `domains` контракта |
| Ручные списки CORS-доменов | пегас знает все домены проекта и сам настраивает заголовки (`services.<name>.cors`) |
| env «про топологию» (порты, адреса соседей, NODE_ENV) | вычисляется пегасом, код читает готовые значения через Runtime SDK |

`pegas.json` в корне репо — единственный источник истины о топологии.

### Архитектура

Один легковесный Caddy-шлюз (`pegas-gateway`, ~30 МБ RAM) держит порты 80 и 443.
Каждый проект и сценарий живёт в собственной private bridge-сети
`pegas-net-<id>-<сценарий>`; общий шлюз подключается только к сетям тех
проектов, которые маршрутизирует. Скоуп-алиасы (`<проект>-<сценарий>-<сервис>`)
действуют внутри этой сети. Контейнерная статика (например, Caddyfile для
file_server внутри образа) — легитимна и не является конфигом шлюза.

```mermaid
flowchart TD
    Client["Клиенты / Браузеры (HTTPS :443 / HTTP :80)"]
    Gateway["Shared Gateway: pegas-gateway<br/>~30 МБ RAM · Auto Let's Encrypt · Caddy L7"]

    subgraph NetA["Network: pegas-net-project-a-development"]
        AppA["Проект A · development · web"]
    end
    subgraph NetB["Network: pegas-net-project-b-stage"]
        AppB["Проект B · stage · api"]
    end

    Client -->|443 / 80| Gateway
    Gateway -->|reverse_proxy| AppA
    Gateway -->|reverse_proxy| AppB
```

### Ключевые принципы

* **Zero Scalars**: каждое поле, зависящее от среды, — строгая карта сценариев (`runtime`, `image`, `port`, `domains` и др.). Корневого `env`, `secrets`, `role`, `deploy` нет.
* **Сценарии вместо окружений**: `scenarios: ["development", "stage", "production"]` — явный список; сценарий выбирается только флагом `-s` при запуске. Ветвления по средам в коде запрещены.
* **Разделение команд**: `pegas connect -s <scenario>` объявляет маршруты всех сервисов сценария (host и docker), `pegas deploy -s <scenario>` поднимает только docker-сервисы и не пишет маршруты.
* **Анти-хайджекинг**: деплой блокируется, если домен уже закреплён за другим проектом.
* **Blue-green opt-in**: `strategy: "blue-green"` для stateless-сервисов — новый слот принимает стабильный alias только после readiness, старый удаляется после drain; остальные сервисы пересоздаются с коротким окном.
* **Автобэкап PostgreSQL**: поле `backup` в контракте добавляет сайдкар с `pg_dump -Fc` и named-volume — без cron и systemd на хосте. Политика задаётся в `pegas.json`, см. [справочник контракта](docs/reference/contract.md#автобэкап-postgresql).
* **Zero Dependencies**: чистый TypeScript для Bun/Node 24+, ноль сторонних npm-зависимостей.

---

## Быстрый старт

### 1. Инициализация проекта

```bash
bunx @netrunner714/pegas init
```

`init` — тонкий scaffolder: создаёт блок Pegas в AGENTS.md, каталог `.pegas/`
и правит `.gitignore` (`.env*` + `!.env.example` + `.pegas`).
Контракт `pegas.json` **не создаётся и не трогается** — его пишет разработчик
или агент по [схеме](https://netrunner714.ru/pegas/schemas/pegas.json) и эталону `example.json`.

### 2. Написать контракт

```jsonc
{
  "$schema": "https://netrunner714.ru/pegas/schemas/pegas.json",
  "projectName": "my-app",
  "scenarios": ["development", "stage", "production"],
  "gateway": {
    "development": { "httpPort": 80, "httpsPort": 443 },
    "stage":       { "httpPort": 80, "httpsPort": 443, "acmeEmail": "admin@example.com" },
    "production":  { "httpPort": 80, "httpsPort": 443, "acmeEmail": "admin@example.com" }
  },
  "services": {
    // development: api — host-процесс (bun run dev), stage/production — docker
    "api": {
      "runtime":  { "development": { "driver": "bun" }, "stage": { "driver": "docker" }, "production": { "driver": "docker" } },
      "build":    { "development": null, "stage": { "context": "." }, "production": { "context": "." } },
      "port":     { "development": 3000, "stage": 3000, "production": 3000 },
      "domains":  { "development": ["api.my-app.localhost"], "stage": ["api-stage.example.com"], "production": ["api.example.com"] },
      "cors":     { "development": true, "stage": true, "production": true },
      "env":      { "DATABASE_HOST": { "development": "localhost", "stage": "pegas://postgres", "production": "pegas://postgres" } },
      "secrets":  ["DATABASE_URL"]
    },
    "postgres": {
      "runtime": { "development": { "driver": "docker" }, "stage": { "driver": "docker" }, "production": { "driver": "docker" } },
      "image":   { "development": "postgres:18-alpine", "stage": "postgres:18-alpine", "production": "postgres:18-alpine" },
      "port":     { "development": 5432, "stage": 5432, "production": 5432 },
      "volumes":  { "development": ["pgdata:/var/lib/postgresql"], "stage": ["pgdata:/var/lib/postgresql"], "production": ["pgdata:/var/lib/postgresql"] },
      "secrets":  ["DATABASE_URL"]
    }
  }
}
```

`scenarios` — открытый список: имён может быть сколько угодно, имена произвольны (`^[a-z0-9-]+$`); три выше — конвенция, не ограничение. Каждая сценарная карта (runtime, port, domains…) обязана содержать ровно эти ключи.

Проверка: `pegas check` — рид-онли аудит (контракт, паритет секретов, git-гигиена, свежесть артефактов,
dev-конфигурация Next.js на доменах `*.localhost`).

### 3. Локальная разработка с HTTPS

```bash
pegas ca install            # доверенный Root CA (один раз на машину)
pegas connect -s development # объявить маршруты всех сервисов сценария
pegas deploy -s development  # поднять только docker-сервисы (БД, контейнеры)
bun run dev                  # host-сервисы (driver: "bun") — когда нужно

`connect` — единственный владелец route-файлов: он регистрирует и host-, и
docker-сервисы, не запуская процессы. `deploy` не трогает маршруты. Порты
внутри project-сети канонические (`db:5432`), поэтому один и тот же порт в
разных проектах не конфликтует.
```

### 4. Деплой на VPS

```bash
pegas connect -s production
pegas deploy -s production
```

---

## Команды

| Команда | Описание |
|---|---|
| `pegas init` | Сгенерировать/обновить артефакты пегаса в репо (AGENTS-блок, .pegas/, .gitignore) |
| `pegas check` | Рид-онли аудит: контракт, секреты, git-гигиена, свежесть артефактов |
| `pegas connect -s <scenario>` | Объявить маршруты всех сервисов сценария в шлюзе |
| `pegas run <service> -s <scenario> -- <command> [args...]` | Запустить host-сервис с его контекстом, конфигурацией и секретами |
| `pegas disconnect -s <scenario>` | Снять маршруты сценария |
| `pegas deploy -s <scenario>` | Поднять docker-сервисы сценария (без маршрутов) |
| `pegas down [--env <scenario>]` | Остановить контейнеры; маршруты connect сохраняются |
| `pegas logs -f [service]` | Логи контейнеров (Ctrl+C только отвязывает вывод) |
| `pegas status` | Дашборд шлюза: контейнеры, маршруты, домены |
| `pegas types -s <scenario>` | Типизированная обёртка Runtime SDK: ключи сервисов проверяет `tsc` |
| `pegas ca <install\|remove>` | Доверенный локальный HTTPS: Root CA |
| `pegas update` | Обновить pegas (`--latest` для мажоров) |

Полный справочник флагов: [docs/reference/cli.md](docs/reference/cli.md) (генерируется из кода).

---

## Доктрина доступа к конфигурации в коде

Env — транспорт инъекции, а не источник знания о топологии.

| Слой | Где живёт значение | Как читает код |
|---|---|---|
| **Топология** (порт, домены, адреса соседей, сценарий) | `pegas.json` | `currentService()`, `services()` из SDK — никогда `process.env.PORT` |
| **Секреты** | `.env` / CI-хранилище (инжектируются деплоем) | `secret("KEY")` из SDK — с понятной ошибкой и списком ожидаемых |
| **Несекретный app-конфиг** | `services.*.env` контракта (инжектируется как env) | прямой `process.env.MY_KEY` — разрешён, ключ задекларирован в контракте |

Запрещены в коде: `PORT`, `APP_DOMAIN`, `CLIENT_ORIGINS`, ветвления по NODE_ENV/похожим — всё это выводится платформой.

### Runtime SDK

```ts
import { currentService, services, secret } from "@netrunner714/pegas/runtime";

const port = currentService().port;      // порт из контракта
const api = services().api.internalUrl;  // адрес соседнего сервиса (discovery)
const key = secret("DATABASE_URL");      // секрет с понятной ошибкой
```

Контекст инжектится в каждый контейнер переменной `PEGAS_CONTEXT`; у host-сервисов его заменяет файл `.pegas/context.json`, а при нескольких host-сервисах нужный выбирается переменной `PEGAS_SERVICE` (`.pegas/context.<service>.json`). Код не парсит
`process.env` и не ветвится по средам: сценарий выбирает запуск, код читает готовые значения.

`currentService().rootDomain` вычисляется по встроенному Public Suffix List: для `app.example.co.uk` это `.example.co.uk`, для localhost, IP и reserved-зон — host-only. Экзотическую зону можно задать явно через `PEGAS_COOKIE_DOMAIN`.

### Service discovery: `pegas://`

В env-контракте значение `"pegas://<имя-сервиса>"` разворачивается при генерации манифеста
во внутренний адрес сети (`<scheme>://<project>-<scenario>-<service>:<port>`). Схема берётся из
`services.<name>.protocol`; без объявления — по образу целевого image (redis/postgresql/http),
а для бинарных образов без protocol `pegas check` предупреждает. Для статических образов без импорта SDK.

### Egress-сервис: HTTP-прокси с VLESS/Reality-выходом

Обычный docker-сервис с полем `egress` превращается в исходящий прокси. Pegas сам собирает
Xray-конфиг из секрета, монтирует его через compose-`configs`, не публикует порт и выставляет
healthcheck процесса:

```jsonc
"egress": {
  "runtime": { "production": { "driver": "docker" } },
  "image":   { "production": "ghcr.io/xtls/xray-core:26.11.9" },
  "port":    { "production": 10809 },
  "secrets": ["EGRESS_VLESS_URL"],
  "egress":  { "secret": "EGRESS_VLESS_URL" }
},
"api": {
  "env": { "EGRESS_PROXY_URL": { "production": "pegas://egress" } }
}
```

Значение `EGRESS_VLESS_URL` — полная `vless://`-ссылка в `.env`. Соседние сервисы получают
`http://<project>-<scenario>-egress:10809`; TLS/Reality-параметры, транспорт (`tcp`, `xhttp`,
`ws`, `grpc`) и ключи берутся из ссылки. Порт наружу не публикуется, `build`, `ports` и
`scope: "shared"` для egress запрещены.

### Подключение приложения: `egressFetch`

Адрес прокси задаётся несекретным конфигом `EGRESS_PROXY_URL` из `services.<сервис>.env` контракта: `direct` в development, `pegas://egress` в stage и production.

```ts
import { egressFetch } from "@netrunner714/pegas/runtime";

const res = await egressFetch("https://api.telegram.org/bot<token>/sendMessage", { method: "POST" });
```

- `direct`, `none`, `off` (без учёта регистра) или отсутствие значения — обычный global fetch, init передаётся как есть.
- Заданный http(s) URL на Node 26 — undici ProxyAgent; недоступный прокси даёт ошибку запроса, скрытого переключения на direct нет.
- Заданный URL на Bun — ошибка запуска (fail closed): Bun 1.4.4 не применяет proxy и ходит напрямую.
- В proxy-режиме Next.js-опции `cache` и `next` отбрасываются: undici их не принимает, кэширование и теги Next в этом режиме не действуют.
- Маршрутизируется только то, что вызвано через `egressFetch`; другие HTTP-клиенты и SDK маршрут не получают. Адрес прокси не логируется.

---

## Для ИИ-агентов

* **Строгий JSON-режим**: `--json` у всех команд.
* **Никаких интерактивных зависаний**: команды не задают вопросов.
* **Строгие флаги**: неизвестный флаг — ошибка со списком валидных.
* **Контекст в одном файле**: `pegas llms` и [llms.txt](llms.txt) — компактный полный контекст.
* **Аудит без мутаций**: `pegas check` только читает; единственный мутатор в репо — `pegas init`.

---

## Документация

| Раздел | Содержание |
|---|---|
| [Быстрый старт](docs/tutorials/quickstart.md) | Пошагово от init до деплоя |
| [Руководства](docs/how-to/) | [init](docs/how-to/init.md), [локальный HTTPS](docs/how-to/local-https.md), [Next.js](docs/how-to/nextjs.md) |
| [Справочники](docs/reference/) | [CLI](docs/reference/cli.md) (генерируется), [контракт](docs/reference/contract.md) |
| [Архитектура](docs/explanation/architecture.md) | Устройство и обоснование решений |
| [Контекст для агентов](llms.txt) | Полный контекст для ИИ-ассистентов |

---

## Contributors

- **NETRUNNER714** — автор и мейнтейнер.
- **DeepSeek** — AI-ассистент: бэклог issue, реализация, тесты, документация.

Подробнее — [CONTRIBUTORS.md](CONTRIBUTORS.md).

## Лицензия

MIT © [NETRUNNER714](https://netrunner714.ru)
