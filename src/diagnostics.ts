import type { ContractValidationIssue } from "./contract.js";

/**
 * Единый формат машинных диагностик (issue #18).
 *
 * Ошибки check/deploy публикуются как массив diagnostics с устойчивыми
 * code/stage; path/allowedValues/ruleId позволяют агенту исправить контракт
 * без догадок. Коды после выпуска считаются стабильным API.
 */

export type DiagnosticStage = "contract" | "secrets" | "dns" | "compose" | "gateway" | "runtime";

export interface PegasDiagnostic {
  code: string;
  stage: DiagnosticStage;
  message: string;
  path?: string;
  allowedValues?: string[];
  ruleId?: string;
  docsUrl?: string;
  example?: string;
}

export const DIAGNOSTICS_DOCS_URL =
  "https://github.com/netrunner714/pegas/blob/main/docs/reference/diagnostics.md";

export const DIAGNOSTIC_CODES = {
  contractFileMissing: "CONTRACT_FILE_MISSING",
  contractParseFailed: "CONTRACT_PARSE_FAILED",
  contractInvalid: "CONTRACT_INVALID",
  secretsInvalid: "SECRETS_INVALID",
  dnsStrictFailed: "DNS_STRICT_FAILED",
  domainConflict: "DOMAIN_CONFLICT",
  composeConfigFailed: "COMPOSE_CONFIG_FAILED",
  composeResolveFailed: "COMPOSE_RESOLVE_FAILED",
  runtimeApplyFailed: "RUNTIME_APPLY_FAILED",
  runtimeReadinessFailed: "RUNTIME_READINESS_FAILED",
  gatewayTransactionFailed: "GATEWAY_TRANSACTION_FAILED",
} as const;

export function diagnostic(input: PegasDiagnostic): PegasDiagnostic {
  return input;
}

/** Диагностики из ошибок валидатора: контракт, путь, разрешённые значения. */
export function contractDiagnostics(issues: ContractValidationIssue[]): PegasDiagnostic[] {
  return issues.map((issue) =>
    diagnostic({
      code: DIAGNOSTIC_CODES.contractInvalid,
      stage: "contract",
      message: issue.message,
      path: issue.path,
      ...(issue.allowedValues ? { allowedValues: issue.allowedValues } : {}),
      ...(issue.ruleId ? { ruleId: issue.ruleId } : {}),
      ...(issue.ruleId ? { docsUrl: DIAGNOSTICS_DOCS_URL } : {}),
    })
  );
}

/** Одна диагностика на строку ошибки (secrets/иные текстовые списки). */
export function diagnosticsFromErrors(
  errors: string[],
  code: string,
  stage: DiagnosticStage
): PegasDiagnostic[] {
  return errors.map((message) => diagnostic({ code, stage, message }));
}

export function diagnosticCodeList(): string[] {
  return Object.values(DIAGNOSTIC_CODES);
}