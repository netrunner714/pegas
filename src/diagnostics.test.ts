import { describe, it, expect } from "bun:test";
import { contractDiagnostics, diagnosticsFromErrors, DIAGNOSTIC_CODES, DIAGNOSTICS_DOCS_URL } from "./diagnostics.js";

describe("issue #18: единый формат диагностик", () => {
  it("правило контракта переносит path, ruleId и allowedValues", () => {
    const [diag] = contractDiagnostics([
      {
        path: "services.api.production.runtime.driver",
        message: 'driver: "docker" | "bun"',
        ruleId: "contract.runtime.driver",
        allowedValues: ["docker", "bun"],
      },
    ]);
    expect(diag).toEqual({
      code: DIAGNOSTIC_CODES.contractInvalid,
      stage: "contract",
      message: 'driver: "docker" | "bun"',
      path: "services.api.production.runtime.driver",
      allowedValues: ["docker", "bun"],
      ruleId: "contract.runtime.driver",
      docsUrl: DIAGNOSTICS_DOCS_URL,
    });
  });

  it("обычная ошибка без ruleId не получает docsUrl и allowedValues", () => {
    const [diag] = contractDiagnostics([{ path: "services.web", message: "bad" }]);
    expect(diag.ruleId).toBeUndefined();
    expect(diag.allowedValues).toBeUndefined();
    expect(diag.docsUrl).toBeUndefined();
  });

  it("текстовые ошибки secrets получают код и стадию", () => {
    const list = diagnosticsFromErrors(["Missing required secrets in .env: DB_URL"], DIAGNOSTIC_CODES.secretsInvalid, "secrets");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ code: "SECRETS_INVALID", stage: "secrets" });
    expect(list[0].message).toContain("DB_URL");
  });
});
