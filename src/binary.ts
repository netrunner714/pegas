import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import child_process from "node:child_process";
import { createHash } from "node:crypto";

export const PEGAS_CADDY_VERSION = "2.9.1";

/**
 * Опубликованные SHA-512 релизных архивов Caddy (issue #13).
 * Ключ — "<platform>:<arch>" в терминах getCaddyReleaseInfo. Хэши взяты из
 * caddy_<version>_checksums.txt официального релиза и зафиксированы в коде:
 * подменённый или повреждённый архив не устанавливается.
 */
export const CADDY_ARCHIVE_CHECKSUMS: Record<string, string> = {
  "linux:amd64": "0412057ba591c33bdb66034d7f32209619ce635147dac3084c79abcbc118a761145e695199f57c6798d88fab077f2b0d9cb999f52ded904c6d464a4eba202932",
  "linux:arm64": "80b917c2bd8aa0892f1386ff97af9e776067dd8cdc4793238869aca7e13f7280f89d1799a1fef08b49af92dbd86684c3ba7a38b9d44afc55ef2eeb33b49e1cbd",
  "linux:armv7": "9650abc74b2a2f014a086536fd52f0c6827adc36e27e82ee3edd8ed2ee82c8bb8f274b5d829be1a809c632214b7d931bd5e760f4cbf87d7d31e3e8ec5f934652",
  "mac:amd64": "41198e1ddd19ce6266395f740c2332d9bc29a9ad31670bf5692a92f17b4c04c4b90fce21b87e7f206c2c404b90542d58944b50d504d555bf530274f42009c32a",
  "mac:arm64": "246b4ab9755b584f81db37b640af806161da9e292277b17f4fa4f3da987da8f959d9b4cd763e0721e15f3680f530b445feac5f9ecfbefd33dc41b911eb5c8c45",
  "windows:amd64": "4f0f85b42015ff2276d08705751472e6a98bdc7fda5ec76dd41b7a0c16fee90af012f1a7beb226164408cfbe656bd3453ed5ccbb596f80c45d0fa1c749fc8da2",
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
  version = "2.9.1"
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
    // 4a. First check versioned binary: ~/.pegas/bin/caddy-v2.9.1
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
