import { describe, it, expect } from "bun:test";
import { cookieRootDomainOf, registrableDomainOf, PUBLIC_SUFFIXES } from "./public-suffix.js";

describe("issue #17: cookie root domain по Public Suffix List", () => {
  it("обычные зоны: последние две метки", () => {
    expect(cookieRootDomainOf("app.example.com")).toBe(".example.com");
    expect(cookieRootDomainOf("example.com")).toBe("example.com");
    expect(cookieRootDomainOf("https://api.example.com:8443/path")).toBe(".example.com");
  });

  it("многоуровневые публичные суффиксы: co.uk, com.au", () => {
    expect(cookieRootDomainOf("app.example.co.uk")).toBe(".example.co.uk");
    expect(cookieRootDomainOf("shop.example.com.au")).toBe(".example.com.au");
    expect(registrableDomainOf("a.b.example.co.uk")).toBe("example.co.uk");
  });

  it("private-суффиксы платформ", () => {
    expect(cookieRootDomainOf("api.user.github.io")).toBe(".user.github.io");
    expect(cookieRootDomainOf("preview.project.vercel.app")).toBe(".project.vercel.app");
  });

  it("сам публичный суффикс — ошибка с подсказкой", () => {
    expect(PUBLIC_SUFFIXES.has("co.uk")).toBe(true);
    expect(() => cookieRootDomainOf("co.uk")).toThrow(/PEGAS_COOKIE_DOMAIN/);
    expect(registrableDomainOf("co.uk")).toBeNull();
  });

  it("localhost, reserved-зоны и IP — host-only", () => {
    expect(cookieRootDomainOf("app.localhost")).toBe("localhost");
    expect(cookieRootDomainOf("localhost")).toBe("localhost");
    expect(cookieRootDomainOf("api.app.test")).toBe("api.app.test");
    expect(cookieRootDomainOf("192.168.1.10")).toBe("192.168.1.10");
    expect(cookieRootDomainOf("[::1]:8080")).toBe("[::1]");
  });

  it("неизвестный суффикс — обычный домен без падения", () => {
    expect(cookieRootDomainOf("app.example.unknownzone")).toBe(".example.unknownzone");
  });
});