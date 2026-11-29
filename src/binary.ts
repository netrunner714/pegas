import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import child_process from "node:child_process";
import { createHash } from "node:crypto";

export const PEGAS_CADDY_VERSION = "2.11.9";

/**
 * Опубликованные SHA-512 релизных архивов Caddy (issue #13).
 * Ключ — "<platform>:<arch>" в терминах getCaddyReleaseInfo. Хэши взяты из
 * caddy_<version>_checksums.txt официального релиза и зафиксированы в коде:
 * подменённый или повреждённый архив не устанавливается.
 */
export const CADDY_ARCHIVE_CHECKSUMS: Record<string, string> = {
  "linux:amd64": "0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75",
  "linux:arm64": "9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0",
  "linux:armv7": "ea042518bfb5eec5070a3119430263ae920b2d1e878c733a80d3d0ced1168afe5816362f295de46915d651a67f31f4d8a67ac67326f507d90cda71274b8ee689",
  "mac:amd64": "c36155058098d916a2f3049be3ade6ccb0a1cb0cf3cb50ee8806ea67d5249e567cf053024a5a4d2d50df5ec338c84c52aae1dfb147dfc62cabe1574a36d39282",
  "mac:arm64": "166a8fdd183dc597ebe3a12d71e2e8eb313ab673ae8d3e286cb92bb0078d04233c23347543f7d7e8285b44136416e6718b0d106afe973de8ede4d81b6809c6bb",
  "windows:amd64": "98753d5d42650383d00619ac70917a217141f9e92314185bf6c1b8b439cfcfdf8393da0ebb4675c8cb3b23d29a19aabe99dc5aca64fa1bfc3a1ba22509b06871",
};

/** Ожидаемая SHA-512 архива; undefined — комбинация не закреплена (fail closed). */
export function getCaddyArchiveChecksum(
  version: string,
  plat: string,
  arch: string
): string | undefined {
  if (version !== PEGAS_CADDY_VERSION) return undefined;
  return CADDY_ARCHIVE_CHECKSUMS[`${plat}:${arch}`];
}

/** Проверяет архив до распаковки: нет пина или хэш не совпал — установка отклоняется. */
export function verifyCaddyArchive(
  version: string,
  plat: string,
  arch: string,
  archive: Buffer
): string {
  const expected = getCaddyArchiveChecksum(version, plat, arch);
  if (!expected) {
    throw new Error(
      `No pinned SHA-512 checksum for Caddy ${version} (${plat}/${arch}); refusing to install an unverified binary.`
    );
  }
  const actual = createHash("sha512").update(archive).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `Caddy archive checksum mismatch for ${version} (${plat}/${arch}): expected ${expected}, got ${actual}. Download rejected.`
    );
  }
  return actual;
}

export interface FindCaddyOptions {
  silent?: boolean;
  cacheDir?: string;
  skipCache?: boolean;
  skipMirror?: boolean;
  customPath?: string;
  useSystemCaddy?: boolean;
  version?: string;
}

export function getCaddyBinaryNames(
  version = PEGAS_CADDY_VERSION,
  platform = process.platform
): { versionedName: string; plainName: string } {
  const isWin = platform === "win32";
  const plainName = isWin ? "caddy.exe" : "caddy";
  const versionedName = isWin ? `caddy-v${version}.exe` : `caddy-v${version}`;
  return { versionedName, plainName };
}

export function getCaddyReleaseInfo(
  platform = process.platform,
  arch = process.arch,
  version = "2.11.9"
): { plat: string; arch: string; ext: string; filename: string; url: string } {
  const platformMap: Record<string, string> = {
    linux: "linux",
    darwin: "mac",
    win32: "windows",
  };
  const archMap: Record<string, string> = {
    x64: "amd64",
    arm64: "arm64",
    arm: "armv7",
  };

  const plat = platformMap[platform];
  const archName = archMap[arch];
  if (!plat || !archName) {
    throw new Error(`Unsupported platform or architecture for Caddy: ${platform}/${arch}`);
  }

  const ext = platform === "win32" ? "zip" : "tar.gz";
  const filename = `caddy_${version}_${plat}_${archName}.${ext}`;
  const url = `https://github.com/caddyserver/caddy/releases/download/v${version}/${filename}`;

  return { plat, arch: archName, ext, filename, url };
}

export function isCaddyVersionCompatible(
  versionOutput: string,
  minMajor = 2,
  minMinor = 8
): boolean {
  const match = versionOutput.match(/v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return false;
  const major = parseInt(match[1], 10);
  const minor = parseInt(match[2], 10);
  if (major > minMajor) return true;
  if (major === minMajor && minor >= minMinor) return true;
  return false;
}

export function checkCaddyVersion(
  binaryPath: string,
  minMajor = 2,
  minMinor = 8
): boolean {
  try {
    const out = child_process
      .execFileSync(binaryPath, ["version"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      })
      .toString();
    return isCaddyVersionCompatible(out, minMajor, minMinor);
  } catch {
    return false;
  }
}

export async function findOrDownloadCaddy(options: FindCaddyOptions = {}): Promise<string> {
  const isWin = process.platform === "win32";
  const version = options.version || PEGAS_CADDY_VERSION;
  const { versionedName, plainName } = getCaddyBinaryNames(version, process.platform);

  // 1. Explicit custom path via option or CADDY_PATH
  const explicitPath = options.customPath || (!options.skipCache ? process.env.CADDY_PATH : undefined);
  if (explicitPath) {
    if (explicitPath.toLowerCase() === "system") {
      options.useSystemCaddy = true;
    } else {
      try {
        await fs.access(explicitPath);
        if (!checkCaddyVersion(explicitPath) && !options.silent) {
          console.warn(`⚠️  Provided Caddy at ${explicitPath} is older than v2.8.0 or incompatible.`);
        }
        return explicitPath;
      } catch {
        if (!options.silent) {
          console.warn(`⚠️  Provided Caddy binary not found at ${explicitPath}`);
        }
      }
    }
  }

  // 2. Explicit system Caddy opt-in (--system-caddy or CADDY_PATH=system)
  if (options.useSystemCaddy) {
    try {
      const whichCmd = isWin ? `where ${plainName}` : `which ${plainName}`;
      const sysPath = child_process
        .execSync(whichCmd, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim()
        .split("\n")[0]
        .trim();
      if (sysPath) {
        if (checkCaddyVersion(sysPath)) {
          return sysPath;
        }
        throw new Error(`System Caddy at ${sysPath} is older than v2.8.0 or incompatible.`);
      }
      throw new Error(`Caddy binary not found in system PATH.`);
    } catch (err: any) {
      throw new Error(`Failed to use system Caddy: ${err?.message || "not found in PATH"}`);
    }
  }

  // 3. Check explicitly provided cacheDir
  if (options.cacheDir) {
    const customVersioned = path.join(options.cacheDir, versionedName);
    const customPlain = path.join(options.cacheDir, plainName);
    try {
      await fs.access(customVersioned);
      return customVersioned;
    } catch {}
    try {
      await fs.access(customPlain);
      return customPlain;
    } catch {}
  }

  const homeCacheDir = path.join(os.homedir(), ".pegas", "bin");
  const homeVersionedBinary = path.join(homeCacheDir, versionedName);
  const homePlainBinary = path.join(homeCacheDir, plainName);

  if (!options.skipCache) {
    // 4. Check managed cached binary in ~/.pegas/bin/
    // 4a. First check versioned binary: ~/.pegas/bin/caddy-v<version>
    try {
      await fs.access(homeVersionedBinary);
      if (checkCaddyVersion(homeVersionedBinary)) {
        return homeVersionedBinary;
      }
    } catch {}

    // 4b. Fallback check plain binary: ~/.pegas/bin/caddy (and promote it if compatible)
    try {
      await fs.access(homePlainBinary);
      if (checkCaddyVersion(homePlainBinary)) {
        try {
          await fs.copyFile(homePlainBinary, homeVersionedBinary);
          if (!isWin) {
            await fs.chmod(homeVersionedBinary, 0o755);
          }
          return homeVersionedBinary;
        } catch {
          return homePlainBinary;
        }
      }
    } catch {}

    // 5. Репо-кэш .cache/bin больше не используется (см. docs/dev.md)
  }

  // 6. Download official Caddy release into ~/.pegas/bin/
  const primaryCacheDir = options.cacheDir || homeCacheDir;
  const targetVersionedBinary = path.join(primaryCacheDir, versionedName);
  const targetPlainBinary = path.join(primaryCacheDir, plainName);

  if (!options.silent) {
    console.log(`⬇️  Managed Caddy v${version} not found in cache. Downloading official release...`);
  }
  await fs.mkdir(primaryCacheDir, { recursive: true });

  const { filename, url, plat, arch } = getCaddyReleaseInfo(process.platform, process.arch, version);

  const archivePath = path.join(primaryCacheDir, filename);

  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download Caddy from ${url}: ${res.status} ${res.statusText}`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  // issue #13: неустановленный/подменённый архив не попадает на диск и в распаковку.
  const archiveDigest = verifyCaddyArchive(version, plat, arch, buffer);
  await fs.writeFile(archivePath, buffer);

  // Extract binary
  if (isWin) {
    child_process.execSync(`tar -xf "${archivePath}" -C "${primaryCacheDir}" "${plainName}"`);
  } else {
    child_process.execSync(`tar -xzf "${archivePath}" -C "${primaryCacheDir}" "${plainName}"`);
  }

  // Copy extracted plainName to targetVersionedBinary and ensure executable
  if (targetPlainBinary !== targetVersionedBinary) {
    await fs.copyFile(targetPlainBinary, targetVersionedBinary);
  }
  if (!isWin) {
    await fs.chmod(targetVersionedBinary, 0o755);
    await fs.chmod(targetPlainBinary, 0o755);
  }

  // Cleanup archive
  await fs.unlink(archivePath).catch(() => {});

  // Mirror to ~/.pegas/bin/ if primary was different
  if (!options.skipMirror && primaryCacheDir !== homeCacheDir) {
    try {
      await fs.mkdir(homeCacheDir, { recursive: true });
      await fs.copyFile(targetVersionedBinary, homeVersionedBinary);
      await fs.copyFile(targetPlainBinary, homePlainBinary);
      if (!isWin) {
        await fs.chmod(homeVersionedBinary, 0o755);
        await fs.chmod(homePlainBinary, 0o755);
      }
    } catch {}
  }

  if (!options.silent) {
    console.log(`✓ Caddy v${version} installed to ${targetVersionedBinary} (sha512 ${archiveDigest.slice(0, 16)}…)`);
  }

  return targetVersionedBinary;
}