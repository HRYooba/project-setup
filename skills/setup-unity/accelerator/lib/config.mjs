// マネージャ設定（manager.json）と Unity Accelerator 設定ファイル（unity-accelerator.cfg）の
// 生成・非破壊マージ・バリデーション・サイズ書式変換。
//
// 依存なし（Node 標準のみ）。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_EVICT_RATIO,
  DEFAULT_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_IDLE_TIMEOUT_SEC,
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_MIN_FREE_PERCENT,
  DEFAULT_PORT,
  GIB,
  LARGE_ARTIFACT_REFERENCE_BYTES,
  MIB,
  MIN_RECOMMENDED_CACHE_BYTES,
  OFFICIAL_INSTALLER,
} from "./constants.mjs";
import { resolvePaths } from "./paths.mjs";
/* global process */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** アトミックな JSON 書き込み（同一ディレクトリ内の一時ファイルから rename）。 */
export function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmpPath, filePath);
}

/** BOM を許容して JSON を読む。未存在なら null、破損なら例外。 */
export function readJsonStrict(filePath) {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`JSON オブジェクトではありません: ${filePath}`);
  }
  return parsed;
}

/** バイト数表現（例: "50GB", "50GiB", "51200MB", 53687091200）を正の整数バイトへ変換する。 */
export function parseByteSize(input) {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0) {
      throw new Error(`容量は正の数で指定してください: ${input}`);
    }
    return Math.floor(input);
  }
  const s = String(input ?? "").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$/i);
  if (!m) {
    throw new Error(`容量の書式が不正です: "${input}"（例: 50GB, 50GiB, 51200MB, バイト数）`);
  }
  const value = Number(m[1]);
  const unit = (m[2] || "b").toLowerCase();
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`容量は正の数で指定してください: "${input}"`);
  }
  const multipliers = {
    b: 1,
    kb: 1000,
    kib: 1024,
    mb: 1000 ** 2,
    mib: MIB,
    gb: GIB, // 運用上の直感（50GB = 50 GiB 基準）に揃える
    gib: GIB,
    tb: 1024 ** 4,
    tib: 1024 ** 4,
  };
  return Math.floor(value * multipliers[unit]);
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GiB`;
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.floor(bytes)} B`;
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host ?? "").trim().toLowerCase());
}

export function defaultManagerConfig(paths, { platform = process.platform } = {}) {
  return {
    version: 1,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    httpPort: DEFAULT_HTTP_PORT,
    persistDir: paths.defaultPersistDir,
    cacheDir: paths.defaultCacheDir,
    maxCacheBytes: DEFAULT_MAX_CACHE_BYTES,
    evictUntilBytes: Math.floor(DEFAULT_MAX_CACHE_BYTES * DEFAULT_EVICT_RATIO),
    minFreePercent: DEFAULT_MIN_FREE_PERCENT,
    idleTimeoutSec: DEFAULT_IDLE_TIMEOUT_SEC,
    binaryPath: platform === "win32" ? OFFICIAL_INSTALLER.defaultWindowsBinary : "unity-accelerator",
  };
}

/** 設定値を検証し、正規化済み設定と警告一覧を返す。 */
export function validateManagerConfig(cfg, { allowNonLoopback = false } = {}) {
  const warnings = [];
  const host = String(cfg.host ?? DEFAULT_HOST).trim();
  if (!host) throw new Error("host が空です。");
  if (!allowNonLoopback && !isLoopbackHost(host)) {
    throw new Error(
      `セキュリティ保護のため loopback 以外の host（${host}）は既定で拒否します。` +
        "Unity Accelerator には認証機構が無いため、LAN 公開が必要な場合のみ --allow-non-loopback を指定してください。"
    );
  }
  if (!isLoopbackHost(host)) {
    warnings.push(
      `loopback 以外（${host}）へバインドします。Unity Accelerator には認証機構が無いため、ファイアウォールで保護してください。`
    );
  }

  const port = Number(cfg.port);
  const httpPort = Number(cfg.httpPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port が不正です: ${cfg.port}（1〜65535）`);
  }
  if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
    throw new Error(`httpPort が不正です: ${cfg.httpPort}（1〜65535）`);
  }
  if (port === httpPort) {
    throw new Error(`port と httpPort に同じ番号（${port}）は指定できません。`);
  }

  const maxCacheBytes = Math.floor(Number(cfg.maxCacheBytes));
  if (!Number.isFinite(maxCacheBytes) || maxCacheBytes < GIB) {
    throw new Error(`maxCacheBytes は 1 GiB 以上を指定してください（指定値: ${cfg.maxCacheBytes}）。`);
  }

  let evictUntilBytes =
    cfg.evictUntilBytes !== undefined && cfg.evictUntilBytes !== null
      ? Math.floor(Number(cfg.evictUntilBytes))
      : Math.floor(maxCacheBytes * DEFAULT_EVICT_RATIO);
  if (!Number.isFinite(evictUntilBytes) || evictUntilBytes <= 0 || evictUntilBytes >= maxCacheBytes) {
    throw new Error(
      `evictUntilBytes（${evictUntilBytes}）は 0 より大きく maxCacheBytes（${maxCacheBytes}）未満である必要があります。`
    );
  }

  const minFreePercent = Number(cfg.minFreePercent ?? DEFAULT_MIN_FREE_PERCENT);
  if (!Number.isFinite(minFreePercent) || minFreePercent < 0 || minFreePercent >= 100) {
    throw new Error(`minFreePercent が不正です: ${cfg.minFreePercent}（0〜99）`);
  }

  const idleTimeoutSec = Number(cfg.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC);
  if (!Number.isFinite(idleTimeoutSec) || idleTimeoutSec < 0) {
    throw new Error(`idleTimeoutSec が不正です: ${cfg.idleTimeoutSec}（0 以上の秒数。0 でアイドル自動停止を無効化）`);
  }

  const persistDir = resolve(String(cfg.persistDir || "").trim());
  const cacheDir = resolve(String(cfg.cacheDir || "").trim());
  const binaryPath = String(cfg.binaryPath || "").trim();
  if (!binaryPath) throw new Error("binaryPath が空です。");

  if (maxCacheBytes < MIN_RECOMMENDED_CACHE_BYTES) {
    warnings.push(
      `キャッシュ上限（${formatBytes(maxCacheBytes)}）が推奨最小値（${formatBytes(MIN_RECOMMENDED_CACHE_BYTES)}）未満です。` +
        "4 GB 超の単一アーティファクトで退避が頻発する恐れがあります。"
    );
  }
  const headroom = maxCacheBytes - evictUntilBytes;
  if (headroom < LARGE_ARTIFACT_REFERENCE_BYTES) {
    warnings.push(
      `退避ヘッドルーム（max - evict = ${formatBytes(headroom)}）が 4.17 GiB 未満です。` +
        "4 GB 超の単一アーティファクト書き込み直後に再退避が起きやすくなります。"
    );
  }

  return {
    config: {
      version: 1,
      host,
      port,
      httpPort,
      persistDir,
      cacheDir,
      maxCacheBytes,
      evictUntilBytes,
      minFreePercent,
      idleTimeoutSec,
      binaryPath,
    },
    warnings,
  };
}

export function loadManagerConfig(homeDir, opts = {}) {
  const paths = resolvePaths(homeDir);
  const defaults = defaultManagerConfig(paths, opts);
  const stored = readJsonStrict(paths.managerConfigPath);
  const merged = stored ? { ...defaults, ...stored } : defaults;
  const { config, warnings } = validateManagerConfig(merged, { allowNonLoopback: true });
  return { paths, config, warnings, exists: stored !== null };
}

/**
 * unity-accelerator.cfg の内容を非破壊マージして生成する。
 * Accelerator 自身が書き込む AgentID / AgentName / DashboardPassword / LastUsed* 等は温存する。
 * キー名は v1.6.19 の `unity-accelerator config help` に合わせる（利用統計の送信可否は CDPOptIn）。
 */
export function buildAcceleratorCfg(managerConfig, existingCfg = {}) {
  const source = existingCfg && typeof existingCfg === "object" && !Array.isArray(existingCfg) ? existingCfg : {};
  // DisableUsageStats は実バイナリに無いキー。過去の版が書いた分を取り除く。
  // eslint-disable-next-line no-unused-vars
  const { DisableUsageStats, ...base } = source;
  return {
    ...base,
    IP: managerConfig.host,
    HTTPPort: managerConfig.httpPort,
    ProtobufPort: managerConfig.port,
    CacheDir: managerConfig.cacheDir,
    CacheMaxUsedBytes: managerConfig.maxCacheBytes,
    CacheMaxUsedPercent: -1,
    CacheEvictUntilUsedBytes: managerConfig.evictUntilBytes,
    CacheEvictUntilUsedPercent: -1,
    CacheMinFreeBytes: -1,
    CacheMinFreePercent: managerConfig.minFreePercent,
    CDPOptIn: false,
  };
}

export function acceleratorCfgPath(managerConfig) {
  return join(managerConfig.persistDir, "unity-accelerator.cfg");
}

/**
 * manager.json と unity-accelerator.cfg を更新する（dryRun 時は書き込まず差分計画だけ返す）。
 */
export function saveManagerAndAcceleratorConfig(homeDir, patch = {}, options = {}) {
  const { dryRun = false, allowNonLoopback = false, platform = process.platform } = options;
  const { paths, config: current } = loadManagerConfig(homeDir, { platform });

  const nextRaw = { ...current, ...patch };
  // maxCacheBytes が更新され、evictUntilBytes が明示指定されなければ比率 80% を再計算する。
  if (patch.maxCacheBytes !== undefined && patch.evictUntilBytes === undefined) {
    nextRaw.evictUntilBytes = Math.floor(Number(patch.maxCacheBytes) * DEFAULT_EVICT_RATIO);
  }
  const { config, warnings } = validateManagerConfig(nextRaw, { allowNonLoopback });

  const cfgPath = acceleratorCfgPath(config);
  let existingAccCfg = {};
  if (existsSync(cfgPath)) {
    existingAccCfg = readJsonStrict(cfgPath) || {};
  }
  const nextAccCfg = buildAcceleratorCfg(config, existingAccCfg);

  if (!dryRun) {
    mkdirSync(config.persistDir, { recursive: true });
    mkdirSync(config.cacheDir, { recursive: true });
    writeJsonAtomic(paths.managerConfigPath, config);
    writeJsonAtomic(cfgPath, nextAccCfg);
  }

  return {
    dryRun,
    paths,
    managerConfigPath: paths.managerConfigPath,
    acceleratorConfigPath: cfgPath,
    config,
    acceleratorConfig: nextAccCfg,
    warnings,
  };
}
