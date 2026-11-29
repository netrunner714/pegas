import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeBuildContextFingerprint } from "./build-fingerprint.js";

function fixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pegas-fp-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

describe("issue #7: fingerprint build context", () => {
  it("изменение содержимого файла меняет fingerprint, повторное совпадение — нет", () => {
    const dir = fixture({ Dockerfile: "FROM node:24\n", "src/app.ts": "export const x = 1;\n" });
    try {
      const first = computeBuildContextFingerprint(dir);
      expect(computeBuildContextFingerprint(dir)).toBe(first);
      fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 2;\n");
      const second = computeBuildContextFingerprint(dir);
      expect(second).not.toBe(first);
      fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n");
      expect(computeBuildContextFingerprint(dir)).toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("изменение Dockerfile меняет fingerprint", () => {
    const dir = fixture({ Dockerfile: "FROM node:24\n", "src/app.ts": "" });
    try {
      const first = computeBuildContextFingerprint(dir);
      fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node:24-slim\n");
      expect(computeBuildContextFingerprint(dir)).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("node_modules и .git не влияют на fingerprint", () => {
    const dir = fixture({ Dockerfile: "FROM node:24\n", "src/app.ts": "" });
    try {
      const first = computeBuildContextFingerprint(dir);
      fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
      expect(computeBuildContextFingerprint(dir)).toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it(".dockerignore исключает каталог, но ! возвращает файл", () => {
    const dir = fixture({
      Dockerfile: "FROM node:24\n",
      ".dockerignore": "docs/\n*.log\n!keep.log\n",
      "docs/readme.md": "a\n",
      "other.log": "a\n",
      "keep.log": "a\n",
    });
    try {
      const first = computeBuildContextFingerprint(dir);
      fs.writeFileSync(path.join(dir, "docs", "readme.md"), "b\n");
      fs.writeFileSync(path.join(dir, "other.log"), "b\n");
      expect(computeBuildContextFingerprint(dir)).toBe(first);
      fs.writeFileSync(path.join(dir, "keep.log"), "b\n");
      expect(computeBuildContextFingerprint(dir)).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("отсутствие Dockerfile — различимое состояние", () => {
    const dir = fixture({ "src/app.ts": "" });
    try {
      const first = computeBuildContextFingerprint(dir);
      fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node:24\n");
      expect(computeBuildContextFingerprint(dir)).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("кастомный dockerfile учитывается по имени", () => {
    const dir = fixture({ "docker/app.Dockerfile": "FROM node:24\n", "src/app.ts": "" });
    try {
      const first = computeBuildContextFingerprint(dir, { dockerfile: "docker/app.Dockerfile" });
      fs.writeFileSync(path.join(dir, "docker", "app.Dockerfile"), "FROM node:24-slim\n");
      expect(computeBuildContextFingerprint(dir, { dockerfile: "docker/app.Dockerfile" })).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
