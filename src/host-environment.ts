import { buildSdkContext } from "./runtime-compose.js";
import { getContractSecretKeys } from "./secrets.js";
import type { PegasContract } from "./types.js";

/** Готовит окружение одного host-процесса; значения секретов не входят в SDK-контекст. */
export function prepareHostEnvironment(
  contract: PegasContract,
  scenario: string,
  serviceName: string,
  projectId: string,
  parentEnv: NodeJS.ProcessEnv,
  secrets: ReadonlyMap<string, string>,
): NodeJS.ProcessEnv {
  if (!contract.scenarios.includes(scenario)) throw new Error(`Неизвестный сценарий: ${scenario}.`);
  const service = contract.services[serviceName];
  if (!service) throw new Error(`Неизвестный сервис: ${serviceName}.`);
  if (!["bun", "systemd"].includes(service.runtime?.[scenario]?.driver)) throw new Error(`Сервис ${serviceName} не является host-процессом в сценарии ${scenario}.`);
  // Docker aliases существуют только внутри private network. Нельзя передать их
  // host-процессу под видом работающего discovery.
  for (const [key, values] of Object.entries(service.env ?? {})) {
    if (values[scenario]?.startsWith("pegas://")) {
      throw new Error(`services.${serviceName}.env.${key}: pegas:// недоступен host-процессу; задайте доступный с хоста адрес.`);
    }
  }
  const context = buildSdkContext(contract, scenario, projectId, serviceName);
  const parsed = JSON.parse(context) as { env?: Record<string, string> };
  const env = { ...parentEnv };
  for (const key of getContractSecretKeys(contract)) delete env[key];
  delete env.PEGAS_SERVICE;
  Object.assign(env, parsed.env ?? {});
  // Bun иначе автоматически загрузит весь .env заново, включая секреты
  // соседних сервисов. Флаг наследуется и вложенными запусками Bun.
  env.BUN_OPTIONS = `${env.BUN_OPTIONS ?? ""} --no-env-file`.trim();
  for (const key of service.secrets ?? []) {
    const value = secrets.get(key) ?? parentEnv[key];
    if (!value) throw new Error(`Для сервиса ${serviceName} отсутствует обязательный секрет ${key}.`);
    env[key] = value;
  }
  env.PEGAS_CONTEXT = context;
  return env;
}
