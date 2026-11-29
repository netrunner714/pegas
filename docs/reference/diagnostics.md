# Машинные диагностики

`pegas check --json` и `pegas deploy --json` публикуют ошибки в едином формате: массив `diagnostics`. Текстовые поля `error`/`details` сохранены для обратной совместимости, но агент должен опираться на `diagnostics`.

## Формат

| Поле | Тип | Описание |
|---|---|---|
| `code` | string | Стабильный машинный код ошибки (см. таблицу ниже) |
| `stage` | string | Источник сбоя: `contract`, `secrets`, `dns`, `compose`, `gateway`, `runtime` |
| `message` | string | Человекочитаемое объяснение |
| `path` | string? | Точное место в контракте (`services.api.production.runtime.driver`) или файле |
| `allowedValues` | string[]? | Допустимые значения, если правило про enum |
| `ruleId` | string? | Стабильный идентификатор правила валидатора |
| `docsUrl` | string? | Ссылка на эту страницу для правил с публичным объяснением |
| `example` | string? | Короткий валидный пример, если правило можно объяснить одним фрагментом |

## Коды

| Код | Stage | Когда возникает |
|---|---|---|
| `CONTRACT_FILE_MISSING` | contract | `pegas.json` не найден |
| `CONTRACT_PARSE_FAILED` | contract | Контракт не разбирается как JSON |
| `CONTRACT_INVALID` | contract | Нарушено правило валидатора; заполнены `path`, при необходимости `ruleId`/`allowedValues` |
| `SECRETS_INVALID` | secrets | Секреты не совпадают с контрактом или отсутствуют в `.env`/`.env.example` |
| `DNS_STRICT_FAILED` | dns | `--strict-dns`, а домен не указывает на сервер |
| `DOMAIN_CONFLICT` | dns | Домен уже закреплён за другим проектом |
| `COMPOSE_CONFIG_FAILED` | compose | `docker compose config -q` завершился ошибкой |
| `COMPOSE_RESOLVE_FAILED` | compose | `deploy --dry-run --resolve` не смог получить нормализованный Compose |
| `RUNTIME_APPLY_FAILED` | runtime | Не удалось применить манифест (сеть, образы, up) |
| `RUNTIME_READINESS_FAILED` | runtime | Контейнер не прошёл readiness-проверку |
| `GATEWAY_TRANSACTION_FAILED` | gateway | Не удалось применить route-файл шлюза (validate/reload/rollback) |

## Правила валидатора

Для семантических правил в `ruleId` публикуется стабильный идентификатор:

| ruleId | Допустимые значения |
|---|---|
| `contract.runtime.driver` | `docker`, `bun` |
| `contract.scope` | `isolated`, `shared` |

Коды и `ruleId` после выпуска считаются стабильным API: изменения — по SemVer.
