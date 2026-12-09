// キャッシュ容量の検査・Prometheus メトリクス取得・サービス停止中だけ許すキャッシュクリア。
//
// 依存なし（Node 標準のみ）。

import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LARGE_ARTIFACT_REFERENCE_BYTES, OFFICIAL_INSTALLER } from "./constants.mjs";
import { formatBytes } from "./config.mjs";
import { getServerStatus, httpGet } from "./server.mjs";

/**
 * ディレクトリ配下のディスク使用量を集計する（symlink は辿らない）。
 */
export function inspectDirectoryUsage(dir) {
  if (!existsSync(dir)) {
    return { exists: false, totalBytes: 0, fileCount: 0, dirCount: 0, largestFile: null };
  }
  let totalBytes = 0;
  let fileCount = 0;
  let dirCount = 0;
  let largestFile = null;

  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(cur, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        dirCount++;
        stack.push(full);
      } else if (st.isFile()) {
        fileCount++;
        totalBytes += st.size;
        if (!largestFile || st.size > largestFile.bytes) {
          largestFile = { path: full, bytes: st.size, formatted: formatBytes(st.size) };
        }
      }
    }
  }

  return { exists: true, totalBytes, fileCount, dirCount, largestFile };
}

/** Prometheus テキストからキャッシュ関連カウンタを拾う。 */
export function parsePrometheusSummary(text) {
  const metrics = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^([a-zA-Z0-9_:]+)(?:\{[^}]*\})?\s+([0-9eE.+-]+)$/);
    if (!m) continue;
    const [, key, val] = m;
    if (!/cache|artifact|evict|bytes|hit|miss/i.test(key)) continue;
    const num = Number(val);
    if (Number.isFinite(num)) metrics[key] = (metrics[key] || 0) + num;
  }
  return metrics;
}

/** 稼働中 Accelerator の /metrics を取得して要約する（取れなければ null）。 */
export async function fetchPrometheusSummary(host, httpPort, timeoutMs = 1000) {
  const res = await httpGet(host, httpPort, "/metrics", { timeoutMs });
  return res?.ok ? parsePrometheusSummary(res.body) : null;
}

export async function getCacheStatus(config, deps = {}) {
  const usage = inspectDirectoryUsage(config.cacheDir);
  const persistUsage = inspectDirectoryUsage(config.persistDir);
  const maxBytes = config.maxCacheBytes;
  const evictUntilBytes = config.evictUntilBytes;
  const usagePercent = maxBytes > 0 ? Number(((usage.totalBytes / maxBytes) * 100).toFixed(2)) : 0;
  const remainingBytes = Math.max(0, maxBytes - usage.totalBytes);
  const headroomBytes = Math.max(0, maxBytes - evictUntilBytes);

  const server = await getServerStatus(config, deps);
  const fetchMetrics = deps.fetchMetrics || fetchPrometheusSummary;
  const metrics = server.running ? await fetchMetrics(config.host, config.httpPort) : null;

  return {
    cacheDir: config.cacheDir,
    persistDir: config.persistDir,
    exists: usage.exists,
    usedBytes: usage.totalBytes,
    usedFormatted: formatBytes(usage.totalBytes),
    fileCount: usage.fileCount,
    largestFile: usage.largestFile,
    persistBytes: persistUsage.totalBytes,
    persistFormatted: formatBytes(persistUsage.totalBytes),
    maxBytes,
    maxFormatted: formatBytes(maxBytes),
    evictUntilBytes,
    evictUntilFormatted: formatBytes(evictUntilBytes),
    usagePercent,
    remainingBytes,
    remainingFormatted: formatBytes(remainingBytes),
    evictionHeadroomBytes: headroomBytes,
    evictionHeadroomFormatted: formatBytes(headroomBytes),
    headroomFits417GbArtifact: headroomBytes >= LARGE_ARTIFACT_REFERENCE_BYTES,
    serverRunning: server.running,
    metrics,
  };
}

/**
 * キャッシュディレクトリを空にする。サービスが稼働中か、期待エンドポイントが待ち受けている間は拒否する
 * （bbolt と書き込み途中のアーティファクトを壊さないため）。
 * サービスは cfg 変更の未反映で別ポートを開いていることがあるので、ポートだけでなくサービス状態も見る。
 */
export async function clearCache(config, { dryRun = false, service = null, deps = {} } = {}) {
  const server = await getServerStatus(config, deps);
  const serviceRunning = Boolean(service?.supported && service.running);
  if (server.running || serviceRunning) {
    const where = serviceRunning ? `サービス "${service.serviceName}" として` : `${server.endpoint} で`;
    return {
      cleared: false,
      blocked: true,
      dryRun,
      reason:
        `Unity Accelerator が${where}稼働中のためキャッシュ削除を中止しました。` +
        `管理者 PowerShell で Stop-Service ${OFFICIAL_INSTALLER.windowsServiceName} を実行してから再度実行し、` +
        `終わったら Start-Service ${OFFICIAL_INSTALLER.windowsServiceName} で戻してください。`,
    };
  }

  const before = inspectDirectoryUsage(config.cacheDir);
  if (!before.exists) {
    return {
      cleared: false,
      blocked: false,
      dryRun,
      cacheDir: config.cacheDir,
      reclaimedBytes: 0,
      reclaimedFormatted: "0 B",
      removedFileCount: 0,
      message: "キャッシュディレクトリは存在しません。",
    };
  }

  if (!dryRun) {
    for (const name of readdirSync(config.cacheDir)) {
      rmSync(join(config.cacheDir, name), { recursive: true, force: true });
    }
  }

  return {
    cleared: !dryRun,
    blocked: false,
    dryRun,
    cacheDir: config.cacheDir,
    reclaimedBytes: before.totalBytes,
    reclaimedFormatted: formatBytes(before.totalBytes),
    removedFileCount: before.fileCount,
  };
}
