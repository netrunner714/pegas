# Контракт pegas.json

> Справочник всех полей декларативного контракта. Контракт хранится в корне проекта
> и коммитится в git: он — единственный источник истины о топологии, из него на каждый
> деплой генерируется эфемерный манифест. Машинный источник правды —
> [JSON Schema](https://netrunner714.ru/pegas/schemas/pegas.json); эталон — `example.json` в репо pegas.

## Корневые поля

| Поле | Тип | Default | Описание |
|---|---|---|---|
| `$schema` | string | — | URL JSON-схемы: автодополнение и валидация в IDE |
| `projectName` | string | — | slug `^[a-z0-9][a-z0-9-]*$`: основа сетевых алиасов, compose-проектов и dev-доменов `<project>.localhost` |
| `scenarios` | string[] | — | **обязательно**. Явный список всех сценариев проекта; каждая сценарная карта обязана содержать ровно эти ключи. Имена `^[a-z0-9-]+$`, без канонизации (`dev` ≠ `development`) |
| `gateway` | object | — | **обязательно**. Конфигурация общего шлюза по сценариям |
| `services` | object | — | **обязательно**. Сервисы проекта; ключ — имя сервиса `^[a-z0-9-]+$` |

Корневых `env`, `secrets`, `deploy`, `devGateway`, `runtime` **нет** — их заменили сценарные карты (Zero Scalars).

## Секция `gateway.<scenario>`

| Поле | Тип | Default | Описание |
|---|---|---|---|
| `httpPort` | number | — | Машинный HTTP-порт общего шлюза. Должен совпадать с `PEGAS_GATEWAY_HTTP_PORT` (по умолчанию 80), иначе валидатор отвергает контракт |
| `httpsPort` | number | — | Машинный HTTPS-порт общего шлюза. Должен совпадать с `PEGAS_GATEWAY_HTTPS_PORT` (по умолчанию 443) |
| `admin` | boolean | false | Только `false`: Caddy admin endpoint нужен pegas для перезагрузки конфигурации и слушает loopback; `true` отклоняется |
| `acmeEmail` | string | — | ACME email проекта: site-level `tls { issuer acme { email } }` для публичных доменов. Системный email шлюза задаётся `PEGAS_ACME_EMAIL` |

## Поля сервиса (`services.<name>`)

Все поля, кроме `secrets`, — **карты сценариев**: значение для каждого ключа из корневого `scenarios`, пропуски запрещены.

| Поле | Тип | Описание |
|---|---|---|
| `runtime` | map | **обязательно**. Драйвер сценария: `{ "driver": "docker" \| "bun" }`. Host-сценарии (`bun`) пегас не поднимает — их запускает разработчик (`bun run dev`) |
| `image` | map | Docker-образ; обязателен для docker-сервисов без `build` (например `postgres:18-alpine`) |
| `build` | map | Сборка: `{ context, dockerfile, target, args }`; `null` в host-сценариях |
| `command` | map | Команда процесса в контейнере (переопределяет CMD образа) |
| `hostCommand` | map | Executable и аргументы host-сервиса; в других сценариях `null` |
| `hostCwd` | map | Рабочая папка host-сервиса относительно корня проекта; `null` означает корень |
| `port` | map | Логический TCP-порт; обязателен при `domains`. Основа алиаса и `PEGAS_CONTEXT` |
| `ports` | map | Проброс на хост (compose-синтаксис); `[]` вне development — норма (закрытый сервис) |
| `publicHost` | map | **DNS-имя** (строка, не объект!) для публичного TCP-сервиса; Caddy его не маршрутизирует, TLS — ответственность сервиса |
| `strategy` | map | Стратегия обновления: `recreate` (default) или `blue-green` (issue #8). Blue-green — только stateless docker-сервис с `domains`, без `volumes`, `backup`, `egress` и `scope: "shared"`; в первой версии — один такой сервис на сценарий |
| `protocol` | map | Схема endpoint-а для service discovery: `http`, `https`, `grpc`, `postgresql`, `mysql`, `mongodb`, `amqp`… Формат `[a-z][a-z0-9+.-]*`. Без объявления схема выводится по образу (redis/postgresql/http); для бинарных образов `pegas check` предупреждает |
| `domains` | map | HTTP-домены шлюза; строго для HTTP-сервисов. Не-HTTP наружу — `ports` + `publicHost` |
| `routes` | map | Маршруты по пути для доменов сервиса; необработанные запросы идут в сервис-владелец |
| `cors` | map | CORS-заголовки: `true` (все домены проекта) или объект `{ origins, methods, credentials }` |
| `env` | map | **Несекретные** значения конфигурации: на каждый ключ — карта сценариев. Значение `pegas://<имя-сервиса>` разворачивается во внутренний адрес при деплое |
| `secrets` | string[] | **не карта**. Имена секретных ключей (интерфейс зависимостей); значения — из `.env`/CI-хранилища, паритет 1:1 проверяет `pegas check` |
| `volumes` | map | Named-тома по сценариям (compose short syntax). Для `postgres:18+` том монтируется в `/var/lib/postgresql`: образы 18+ хранят данные в каталогах по мажорным версиям, монтирование в `/var/lib/postgresql/data` приводит к рестарт-лупу контейнера |
| `dependsOn` | map | Зависимости: `{ "<имя>": { "condition": "service_healthy" \| "service_started" } }`; в host-сценариях — только пустой объект |
| `healthcheck` | map | Проба: `{ test, interval, timeout, retries }` (compose-формат) |
| `networkAliases` | map | Дополнительные DNS-имена сервиса в private network проекта. Имя обязано быть уникальным в сценарии; scoped-алиас `<runtimeId>-<scenario>-<service>` сохраняется рядом. Межпроектный доступ через alias не работает (проекты в разных сетях): для shared-инфраструктуры используйте `scope: "shared"` |
| `scope` | map | `"isolated"` (по умолчанию) или `"shared"`: сервис живёт в общем пуле инфраструктуры. Для `shared` обязательны `image` поддерживаемого семейства, фактический `port` пула (5432 для PostgreSQL, 6379 для Redis) и объект `shared` |
| `shared` | map | Арендатор пула: `{ name, secret? }`. Идентичность пула учитывает семейство образа (postgres, pgvector, timescale, postgis, redis, valkey) и для расширений — хэш точной ссылки: разные образы одной мажорной версии не делят контейнер и том |
| `egress` | object | HTTP-прокси с VLESS/Reality-выходом: `{ "secret": "EGRESS_VLESS_URL" }`. Pegas генерирует Xray-конфиг из секрета, монтирует через compose-`configs`, не публикует порт; сервис доступен как `pegas://<имя>` (scheme `http`). Требует `image`, `port` и секрет в `secrets`; запрещены `build`, `ports`, `scope: "shared"` Потребитель подключается через `egressFetch` из Runtime SDK: адрес берётся из `EGRESS_PROXY_URL` в `services.<сервис>.env` (`direct` или `pegas://egress`). |
| `backup` | map | Автобэкап PostgreSQL: `{ "every": "1h", "keep": 24 }` или `null` (выключено). Pegas сам добавляет в compose сайдкар `db-backup` с `pg_dump -Fc` и named-volume. Только docker-сервис с образом postgres/pgvector, без `build` и `scope: "shared"`. Пароль — из секрета `passwordSecret` (по умолчанию `POSTGRES_PASSWORD`), пользователь/база — из env `POSTGRES_USER`/`POSTGRES_DB` |

## Сценарные карты (Zero Scalars)

Значение каждого сценарно-зависимого поля — объект с ключами ровно из `scenarios`:

```jsonc
"port": { "development": 3000, "stage": 3000, "production": 3000 }
```

Скаляр на верхнем уровне поля — ошибка валидации. Это правило гарантирует,
что любое окружение описано явно, а не выводится из дефолтов.

## Маршруты по пути

`routes` задаётся у сервиса, владеющего доменом. Для каждого сценария это
массив правил; цель `to` — имя сервиса с объявленным портом. Запросы, не
подошедшие ни под одно правило, направляются сервису-владельцу.

```jsonc
"routes": {
  "development": [{ "path": "/api", "match": "prefix", "to": "api" }],
  "production": [{ "path": "/api", "match": "prefix", "to": "api" }]
}
```

`exact` сопоставляет весь путь; `prefix` сопоставляет сам путь и вложенные
сегменты (`/api` и `/api/users`, но не `/apix`). Более длинные пути имеют
приоритет; при одинаковом пути `exact` проверяется первым. Пути сопоставляются
без учёта регистра. Путь сохраняется при проксировании, а для `prefix` можно
явно указать `"stripPrefix": true`. Строка запроса передаётся цели. CORS и
заголовки безопасности определяются сервисом — владельцем домена. Целевой
сервис не обязан иметь собственный домен. Запуск сервисов остаётся отдельной
задачей `deploy` или локальной команды разработчика.

## Service discovery: `pegas://`

Значение env-ключа вида `"pegas://<имя-сервиса>"` при генерации манифеста
разворачивается во внутренний адрес private network проекта:
`<scheme>://<projectId>-<scenario>-<service>:<port>`.
Схема определяется по образу целевого сервиса (redis, postgres, http).
Ссылка на host-сервис (`driver: "bun"`) — ошибка: внутренний адрес контейнерам недоступен.

Host-процесс можно запустить командой `pegas run <service> -s <scenario> --
<command> [args...]` после `pegas connect` соответствующего сценария. Pegas
проверяет актуальность контекста, передаёт только объявленные сервисом секреты
и запускает executable напрямую, без shell. Адреса `pegas://` доступны только
в контейнерной сети; для host-сервиса нужно явно задать адрес, доступный с хоста.

Для запуска нескольких сервисов `pegas run api web -s development` команды
задаются в сценарных картах `hostCommand`; `hostCwd` выбирает рабочую папку
внутри проекта. Без имён запускаются все host-сервисы с заданной командой.
Команда проверяет конфигурацию всей группы до запуска, затем
запускает процессы одновременно, без проверки готовности или зависимостей.
Неожиданное завершение любого процесса останавливает остальных; после SIGINT или
SIGTERM и пяти секунд ожидания оставшиеся процессы завершаются принудительно.
Переопределение команды после `--` доступно только для одного сервиса.

## Автобэкап PostgreSQL

`backup` — политика, а не ручной cron. Pegas добавляет к PostgreSQL-сервису сайдкар
`<service>-backup` в тот же compose-проект:

```jsonc
"db": {
  "runtime": { "development": { "driver": "docker" }, "production": { "driver": "docker" } },
  "image":   { "development": "postgres:18-alpine", "production": "postgres:18-alpine" },
  "port":    { "development": 5432, "production": 5432 },
  "volumes": { "development": ["pgdata:/var/lib/postgresql"], "production": ["pgdata:/var/lib/postgresql"] },
  "env": {
    "POSTGRES_USER": { "development": "app", "production": "app" },
    "POSTGRES_DB":   { "development": "app", "production": "app" }
  },
  "secrets": ["POSTGRES_PASSWORD"],
  "backup": {
    "development": null,
    "production": { "every": "1h", "keep": 24 }
  }
}
```

Сайдкар:

- использует тот же образ, что и БД (версия `pg_dump` совпадает);
- делает `pg_dump -Fc` в named-volume `backup-<service>`, файлы вида `<db>-YYYYmmddTHHMMSSZ.dump`;
- хранит последние `keep` дампов, старые удаляет только после успешного нового;
- ждёт здоровую БД, имеет healthcheck «последний успешный дамп не старше двух интервалов»;
- запускается и обновляется обычным `pegas deploy -s <scenario>`, без cron/systemd;
- `pegas down` удаляет контейнер, но том с дампами остаётся.

Восстановление пока ручное: взять файл из тома и выполнить `pg_restore -Fc`.

## Доктрина env в коде

| Слой | Источник значения | Чтение в коде |
|---|---|---|
| Топология | `pegas.json` | SDK: `currentService()`, `services()` |
| Секреты | `.env` / CI | SDK: `secret()` |
| Несекретный app-конфиг | `services.*.env` | `process.env.MY_KEY` (ключ задекларирован) |

Подробнее и с примерами — [README](../../README.md#доктрина-доступа-к-конфигурации-в-коде).

## Эволюция контракта

Расширения схемы — не ломающие (SemVer minor). Ломающие изменения — только major
с явным планом миграции. Изменение топологии в репо всегда начинается с правки
`pegas.json`; `pegas check` обязан быть зелёным до коммита.


## Машинные настройки шлюза

Общий Caddy-шлюз один на машину, поэтому его порты и системный ACME email живут в окружении хоста, а не в контракте проекта:

| Переменная | Default | Назначение |
|---|---|---|
| `PEGAS_GATEWAY_HTTP_PORT` | 80 | Хостовый HTTP-порт; контракт обязан указывать то же значение |
| `PEGAS_GATEWAY_HTTPS_PORT` | 443 | Хостовый HTTPS-порт |
| `PEGAS_ACME_EMAIL` | admin@netrunner714.ru | Системный email ACME-аккаунта шлюза; проектный `gateway.<scenario>.acmeEmail` задаёт site-level issuer |

Настройки применяются при создании каталога шлюза; существующие `Caddyfile` и `compose.yml` не перезаписываются. Caddy admin endpoint всегда слушает `localhost:2019`: он нужен pegas для перезагрузки конфигурации и наружу не публикуется.

## Ограничения и границы гарантий

Раздел фиксирует, что Pegas гарантирует, а что остаётся best effort — чтобы документация не обещала больше реализации.

- **Шлюз один на машину.** Порты 80/443, системный ACME email и Caddy admin endpoint — машинные настройки (`PEGAS_GATEWAY_HTTP_PORT`, `PEGAS_GATEWAY_HTTPS_PORT`, `PEGAS_ACME_EMAIL`); контракт лишь сверяется с ними. Существующие `Caddyfile` и `compose.yml` не перезаписываются.
- **`deploy --dry-run` не подтверждает deployability.** `status: valid` означает структурную валидность: доступность образов, build, конфликты host-портов и readiness в dry-run не проверяются и помечены `not_checked`.
- **Shared-пулы.** Арендатор живёт в общем инстансе; идентичность учитывает семейство образа и (для расширений) хэш ссылки. Старый безымянный пул с другим образом не используется: deploy завершается ошибкой до запуска.
- **`protocol` без объявления** выводится по образу (redis/postgresql/http). Для бинарных образов `pegas check` предупреждает, но гарантии протокола нет — объявляйте явно.
- **Cookie root domain.** Встроенный PSL курируемый, а не полный; неизвестный суффикс трактуется как обычный домен. Для экзотических зон задавайте `PEGAS_COOKIE_DOMAIN`.
- **Zero-downtime — только для opt-in blue-green** stateless-сервисов (`strategy: "blue-green"`): новый слот получает alias после readiness, старый удаляется после drain. Остальные сервисы пересоздаются и имеют короткое окно; stateful-сервисы в blue-green не участвуют.
- **Проекты изолированы по сети.** Каждый проект — в своей private bridge-сети; шлюз подключается только к сетям маршрутизируемых проектов. Межпроектный доступ — только через shared-ресурсы; прямой egress контейнера сохраняется.
- **Автобэкап PostgreSQL в контракте** пишет дампы в named-volume на том же хосте; off-host хранение и алерты — вне области Pegas.
