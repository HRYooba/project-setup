// キャッシュ容量の検査・Prometheus メトリクス取得・安全なキャッシュクリア。
//
// 依存なし（Node 標準のみ）。

import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { LARGE_ARTIFACT_REFERENCE_BYTES } from "./constants.mjs";
import { formatBytes } from "./config.mjs";
import { evaluateStopSafety } from "./leases.mjs";
import { getServerStatus } from "./process.mjs";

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

/** 稼働中 Accelerator から Prometheus /metrics の主要カウンタを軽量パースする。 */
export function fetchPrometheusSummary(host, httpPort, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get({ host, port: httpPort, path: "/metrics", timeout: timeoutMs }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        resolve(null);
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (body.length < 512_000) body += chunk;
      });
      res.on("end", () => {
        const metrics = {};
        for (const line of body.split(/\r?\n/)) {
          if (!line || line.startsWith("#")) continue;
          const m = line.match(/^([a-zA-Z0-9_:]+)(?:\{[^}]*\})?\s+([0-9eE.+-]+)$/);
          if (!m) continue;
          const [, key, val] = m;
          if (/cache|artifact|evict|bytes|hit|miss/i.test(key)) {
            const num = Number(val);
            if (Number.isFinite(num)) {
              metrics[key] = (metrics[key] || 0) + num;
            }
          }
        }
        resolve(metrics);
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

export async function getCacheStatus(paths, config, deps = {}) {
  const usage = inspectDirectoryUsage(config.cacheDir);
  const persistUsage = inspectDirectoryUsage(config.persistDir);
  const maxBytes = config.maxCacheBytes;
  const evictUntilBytes = config.evictUntilBytes;
  const usagePercent = maxBytes > 0 ? Number(((usage.totalBytes / maxBytes) * 100).toFixed(2)) : 0;
  const remainingBytes = Math.max(0, maxBytes - usage.totalBytes);
  const headroomBytes = Math.max(0, maxBytes - evictUntilBytes);

  const server = await getServerStatus(paths, config, deps);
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
    metrics,
  };
}

/**
 * キャッシュディレクトリを安全に清掃する。
 * Accelerator 稼働中・有効リース残存・Unity 稼働中は既定で拒否する（bbolt や転送破損の防止）。
 */
export async function cleanCache(paths, config, { dryRun = false, force = false, deps = {} } = {}) {
  const server = await getServerStatus(paths, config, deps);
  const safety = evaluateStopSafety(paths, {
    ignoreUnity: false,
    force,
    reap: true,
    now: deps.now,
    isPidAlive: deps.isPidAlive,
    listUnityProcesses: deps.listUnityProcesses,
  });

  if (!force && server.running) {
    return {
      cleaned: false,
      blocked: true,
      dryRun,
      reason: "Unity Accelerator が稼働中のためキャッシュ削除を中止しました。先に停止してください。",
    };
  }
  if (!safety.allowed) {
    return {
      cleaned: false,
      blocked: true,
      dryRun,
      reason: safety.reason,
    };
  }

  const before = inspectDirectoryUsage(config.cacheDir);
  if (!before.exists) {
    return {
      cleaned: false,
      blocked: false,
      dryRun,
      cacheDir: config.cacheDir,
      reclaimedBytes: 0,
      reclaimedFormatted: "0 B",
      message: "キャッシュディレクトリは存在しません。",
    };
  }

  if (!dryRun) {
    for (const name of readdirSync(config.cacheDir)) {
      rmSync(join(config.cacheDir, name), { recursive: true, force: true });
    }
  }

  return {
    cleaned: !dryRun,
    blocked: false,
    dryRun,
    cacheDir: config.cacheDir,
    reclaimedBytes: before.totalBytes,
    reclaimedFormatted: formatBytes(before.totalBytes),
    removedFileCount: before.fileCount,
  };
}
