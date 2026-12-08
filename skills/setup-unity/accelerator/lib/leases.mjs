// 複数 bot / 複数 Unity セッション共存時のアトミックなリース管理。
//
// 設計要点:
//   - ロックファイル（O_CREAT | O_EXCL 相当の "wx"）で acquire / release / stop 判定を直列化
//   - 各セッションは runtime/leases/<leaseId>.json に PID・TTL・所有者を記録
//   - 操作ごとに PID 生存確認と TTL 期限切れを検査し、異常終了した陳腐化リースを自動回収
//   - 停止可否判定では「残存リース数 === 0」かつ「稼働中 Unity.exe === 0（--ignore-unity 時除く）」を要求
//
// 依存なし（Node 標準のみ）。

import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_PIDLESS_LEASE_TTL_MS,
} from "./constants.mjs";
import { writeJsonAtomic } from "./config.mjs";
/* global process, setTimeout */

const LEASE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

export function validateLeaseId(leaseId) {
  const s = String(leaseId ?? "").trim();
  if (!LEASE_ID_RE.test(s) || s === "." || s === "..") {
    throw new Error(`leaseId が不正です: "${leaseId}"（英数字・._- のみ 1〜80 文字）`);
  }
  return s;
}

/** PID が現在生存しているかを判定する。 */
export function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM はプロセスは存在するが権限不足（生存扱い）。ESRCH は存在しない。
    return err && err.code === "EPERM";
  }
}

/**
 * 稼働中の Unity Editor プロセス一覧を読み取り専用で取得する（絶対に kill しない）。
 * テスト用に環境変数 UNITY_ACCELERATOR_MOCK_UNITY_PIDS="101,202" または "none" で差し替え可能。
 */
export function defaultListUnityProcesses({ env = process.env, platform = process.platform } = {}) {
  if (env.UNITY_ACCELERATOR_MOCK_UNITY_PIDS !== undefined) {
    const raw = env.UNITY_ACCELERATOR_MOCK_UNITY_PIDS.trim();
    if (!raw || raw.toLowerCase() === "none") return [];
    return raw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
      .map((pid) => ({ pid, name: "Unity.exe" }));
  }
  if (platform === "win32") {
    try {
      const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq Unity.exe", "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const procs = [];
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)","(\d+)"/);
        if (m && m[1].toLowerCase() === "unity.exe") {
          procs.push({ pid: Number(m[2]), name: m[1] });
        }
      }
      return procs;
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync("pgrep", ["-x", "Unity"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
      .map((pid) => ({ pid, name: "Unity" }));
  } catch {
    return [];
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryReadLockHolder(lockPath) {
  try {
    return JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

function isLockStale(lockPath, { staleMs, now, isPidAlive }) {
  try {
    const st = statSync(lockPath);
    if (now() - st.mtimeMs >= staleMs) return true;
    const holder = tryReadLockHolder(lockPath);
    if (holder && Number.isInteger(holder.pid) && !isPidAlive(holder.pid)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 排他ロックファイル（"wx"）で区間を直列化する。
 * 異常終了したロック保持者の残骸は PID 生存確認または経過時間で自動回収する。
 */
export async function withLeaseLock(
  lockPath,
  fn,
  {
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    staleMs = DEFAULT_LOCK_STALE_MS,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
  } = {}
) {
  mkdirSync(join(lockPath, ".."), { recursive: true });
  const deadline = now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date(now()).toISOString() }) + "\n");
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        if (isLockStale(lockPath, { staleMs, now, isPidAlive })) {
          try {
            rmSync(lockPath, { force: true });
          } catch {
            // 別プロセスが先に消した／取り直した
          }
          continue;
        }
        if (now() >= deadline) {
          throw new Error(`リースロックの取得がタイムアウトしました（${timeoutMs}ms）: ${lockPath}`);
        }
        await sleep(15 + Math.floor(Math.random() * 25));
        continue;
      }
      throw err;
    }
  }

  try {
    return await fn();
  } finally {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
  }
}

function leaseFilePath(paths, leaseId) {
  return join(paths.leasesDir, `${leaseId}.json`);
}

/**
 * 陳腐化リース（PID 死亡・TTL 期限切れ・破損 JSON）を自動回収し、有効リース一覧と回収一覧を返す。
 * 呼び出し元は withLeaseLock の中から呼ぶこと（読み取りのみの参照時はロック無しでも破壊しない）。
 */
export function scanAndReapLeases(
  paths,
  { reap = true, now = () => Date.now(), isPidAlive = defaultIsPidAlive } = {}
) {
  if (!existsSync(paths.leasesDir)) {
    return { activeLeases: [], reaped: [] };
  }
  const currentTime = now();
  const activeLeases = [];
  const reaped = [];

  for (const name of readdirSync(paths.leasesDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const fullPath = join(paths.leasesDir, name);
    let data;
    try {
      data = JSON.parse(readFileSync(fullPath, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      if (reap) rmSync(fullPath, { force: true });
      reaped.push({ file: name, leaseId: name.replace(/\.json$/, ""), reason: "corrupt" });
      continue;
    }

    const leaseId = typeof data?.leaseId === "string" ? data.leaseId : name.replace(/\.json$/, "");
    const expiresMs = typeof data?.expiresAt === "string" ? Date.parse(data.expiresAt) : NaN;
    // pid: null は PID を持たないリース（TTL だけで回収する）。
    const pidless = data?.pid === null;
    const pid = Number(data?.pid);

    let staleReason = null;
    if (!Number.isFinite(expiresMs) || expiresMs <= currentTime) {
      staleReason = "expired";
    } else if (!pidless && (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid))) {
      staleReason = "dead-pid";
    }

    if (staleReason) {
      if (reap) rmSync(fullPath, { force: true });
      reaped.push({ leaseId, pid: !pidless && Number.isInteger(pid) ? pid : null, owner: data?.owner ?? null, reason: staleReason });
    } else {
      activeLeases.push(data);
    }
  }

  return { activeLeases, reaped };
}

/**
 * リースを取得（同一 leaseId なら冪等に更新）する。
 * pid: null は PID を持たないリース。生死を PID で測れない呼び出し元（すぐ終わる CLI 経由）用で、
 * TTL 超過か release でだけ消える。
 */
export async function acquireLease(
  paths,
  {
    leaseId,
    pid = process.pid,
    owner = "session",
    projectPath = null,
    ttlMs = pid === null ? DEFAULT_PIDLESS_LEASE_TTL_MS : DEFAULT_LEASE_TTL_MS,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  }
) {
  const validId = validateLeaseId(leaseId);
  const pidNum = pid === null ? null : Number(pid);
  if (pidNum !== null && (!Number.isInteger(pidNum) || pidNum <= 0)) {
    throw new Error(`pid が不正です: ${pid}`);
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(`ttlMs は正の数で指定してください: ${ttlMs}`);
  }

  return withLeaseLock(
    paths.leasesLockPath,
    () => {
      mkdirSync(paths.leasesDir, { recursive: true });
      const { reaped } = scanAndReapLeases(paths, { reap: true, now, isPidAlive });
      const ts = now();
      const lease = {
        leaseId: validId,
        pid: pidNum,
        owner: String(owner || "session"),
        projectPath: projectPath ? String(projectPath) : null,
        acquiredAt: new Date(ts).toISOString(),
        expiresAt: new Date(ts + ttlMs).toISOString(),
      };
      writeJsonAtomic(leaseFilePath(paths, validId), lease);
      // 書き込み後の有効リース一覧を再収集（自身含む）
      const after = scanAndReapLeases(paths, { reap: false, now, isPidAlive });
      return {
        lease,
        activeLeases: after.activeLeases,
        reaped,
      };
    },
    { timeoutMs: lockTimeoutMs, now, isPidAlive }
  );
}

/** リースを解放し、残存リース一覧と回収した陳腐化リースを返す。 */
export async function releaseLease(
  paths,
  {
    leaseId,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  }
) {
  const validId = validateLeaseId(leaseId);
  return withLeaseLock(
    paths.leasesLockPath,
    () => {
      const target = leaseFilePath(paths, validId);
      const existed = existsSync(target);
      if (existed) rmSync(target, { force: true });
      const { activeLeases, reaped } = scanAndReapLeases(paths, { reap: true, now, isPidAlive });
      return {
        leaseId: validId,
        released: existed,
        activeLeases,
        reaped,
      };
    },
    { timeoutMs: lockTimeoutMs, now, isPidAlive }
  );
}

/** 現在のリース一覧を返す（reap=true 時はロックを取って陳腐化リースを掃除）。 */
export async function listLeases(
  paths,
  {
    reap = true,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  } = {}
) {
  if (!reap) {
    return scanAndReapLeases(paths, { reap: false, now, isPidAlive });
  }
  return withLeaseLock(
    paths.leasesLockPath,
    () => scanAndReapLeases(paths, { reap: true, now, isPidAlive }),
    { timeoutMs: lockTimeoutMs, now, isPidAlive }
  );
}

/**
 * Accelerator を停止して安全かを判定する。
 * ロック内で呼ぶか、単体チェック用として使用する。
 */
export function evaluateStopSafety(
  paths,
  {
    ignoreUnity = false,
    force = false,
    reap = true,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    listUnityProcesses = defaultListUnityProcesses,
  } = {}
) {
  const { activeLeases, reaped } = scanAndReapLeases(paths, { reap, now, isPidAlive });
  const unityProcesses = listUnityProcesses();

  if (force) {
    return { allowed: true, reason: "forced", activeLeases, unityProcesses, reaped };
  }
  if (activeLeases.length > 0) {
    return {
      allowed: false,
      reason: `他のセッションが利用中のため停止しません（有効リース: ${activeLeases.length} 件）`,
      activeLeases,
      unityProcesses,
      reaped,
    };
  }
  if (!ignoreUnity && unityProcesses.length > 0) {
    return {
      allowed: false,
      reason: `稼働中の Unity Editor が ${unityProcesses.length} 件あるため停止しません（アップロード中断防止。無視する場合は --ignore-unity）`,
      activeLeases,
      unityProcesses,
      reaped,
    };
  }
  return { allowed: true, reason: "safe", activeLeases, unityProcesses, reaped };
}
