// release 忘れの保険: アイドル自動停止ウォッチドッグ。
//
// Worker がクラッシュ・中断して release を呼ばなくても Accelerator が常駐し続けないよう、
// オンデマンド起動に合わせて `cli.mjs _watchdog` を切り離して起こす。
//   - 一定間隔で陳腐化リース（死亡 PID / TTL 超過）を回収する
//   - 有効リース 0 件 かつ 稼働中 Unity.exe 0 件 が idleTimeoutSec 続いたら stopServer で止めて終了する
//   - 有効リースか Unity.exe が 1 つでもあればアイドル計測をやり直す（止めない）
//   - 管理下の Accelerator が居なくなったら（明示 release / stop・外部終了）何もせず終了する
// 停止の可否はロック内で stopServer が改めて判定するので、ここでの判定と食い違っても止めすぎない。
// 1 ホームにつき 1 体。runtime/watchdog.json を排他作成できた個体だけが監視する。
//
// 依存なし（Node 標準のみ）。

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WATCHDOG_MAX_POLL_MS, WATCHDOG_MIN_POLL_MS } from "./constants.mjs";
import { defaultIsPidAlive, defaultListUnityProcesses, listLeases } from "./leases.mjs";
import { getServerStatus, stopServer } from "./process.mjs";
/* global process, setTimeout */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function watchdogPollMs(idleTimeoutSec) {
  return Math.min(WATCHDOG_MAX_POLL_MS, Math.max(WATCHDOG_MIN_POLL_MS, Math.floor((idleTimeoutSec * 1000) / 4)));
}

export function readWatchdogState(paths) {
  try {
    return JSON.parse(readFileSync(paths.watchdogStatePath, "utf8"));
  } catch {
    return null;
  }
}

function claimWatchdog(paths, { idleTimeoutSec, isPidAlive, now }) {
  mkdirSync(dirname(paths.watchdogStatePath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(paths.watchdogStatePath, "wx");
      try {
        writeSync(
          fd,
          JSON.stringify({ pid: process.pid, idleTimeoutSec, startedAt: new Date(now()).toISOString() }) + "\n"
        );
      } finally {
        closeSync(fd);
      }
      return { claimed: true };
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      const holder = readWatchdogState(paths);
      if (holder && Number.isInteger(holder.pid) && holder.pid !== process.pid && isPidAlive(holder.pid)) {
        return { claimed: false, holderPid: holder.pid };
      }
      rmSync(paths.watchdogStatePath, { force: true });
    }
  }
  return { claimed: false, holderPid: null };
}

function releaseWatchdogClaim(paths) {
  const holder = readWatchdogState(paths);
  if (holder && holder.pid === process.pid) rmSync(paths.watchdogStatePath, { force: true });
}

/**
 * 監視ループ本体（_watchdog サブコマンドが呼ぶ）。戻り値は終了理由。
 * idleTimeoutSec <= 0 は無効として即終了する。
 */
export async function runWatchdog(paths, config, opts = {}) {
  const {
    idleTimeoutSec = config.idleTimeoutSec,
    pollMs = watchdogPollMs(idleTimeoutSec),
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    listUnityProcesses = defaultListUnityProcesses,
    probeTcp,
    probeHealth,
  } = opts;
  if (!(idleTimeoutSec > 0)) return { reason: "disabled" };

  const claim = claimWatchdog(paths, { idleTimeoutSec, isPidAlive, now });
  if (!claim.claimed) return { reason: "duplicate", holderPid: claim.holderPid };

  const serverDeps = { isPidAlive, ...(probeTcp ? { probeTcp } : {}), ...(probeHealth ? { probeHealth } : {}) };
  const idleMs = idleTimeoutSec * 1000;
  let idleSince = null;
  try {
    for (;;) {
      const server = await getServerStatus(paths, config, serverDeps);
      if (!server.managed) return { reason: "server-gone", status: server.status };

      const { activeLeases } = await listLeases(paths, { reap: true, now, isPidAlive });
      const unityProcesses = listUnityProcesses();
      if (activeLeases.length === 0 && unityProcesses.length === 0) {
        if (idleSince === null) idleSince = now();
        if (now() - idleSince >= idleMs) {
          const res = await stopServer(paths, config, { now, isPidAlive, listUnityProcesses, ...serverDeps });
          if (res.action === "stopped" || res.action === "already-stopped") {
            return { reason: "idle-stopped", stopped: res.action === "stopped", pid: res.pid ?? null };
          }
          idleSince = null;
        }
      } else {
        idleSince = null;
      }
      await sleep(pollMs);
    }
  } finally {
    releaseWatchdogClaim(paths);
  }
}

/**
 * ウォッチドッグが居なければ切り離して起こす（冪等）。
 * 重複起動の競合は起こされた側の claimWatchdog が排他するので、ここは軽い事前確認だけでよい。
 */
export function ensureWatchdog(paths, opts = {}) {
  const {
    idleTimeoutSec,
    cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs"),
    isPidAlive = defaultIsPidAlive,
    spawnFn = spawn,
  } = opts;
  if (!(idleTimeoutSec > 0)) return { action: "disabled" };

  const holder = readWatchdogState(paths);
  if (holder && Number.isInteger(holder.pid) && isPidAlive(holder.pid)) {
    return { action: "already-running", pid: holder.pid, idleTimeoutSec: holder.idleTimeoutSec };
  }

  mkdirSync(dirname(paths.watchdogLogPath), { recursive: true });
  const logFd = openSync(paths.watchdogLogPath, "a");
  let child;
  try {
    // stdio を親から切り離す。継承すると呼び出し元（spawnSync・パイプ）がウォッチドッグの終了まで戻らない。
    child = spawnFn(
      process.execPath,
      [cliPath, "_watchdog", "--home", paths.home, "--idle-timeout-sec", String(idleTimeoutSec)],
      { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true, env: process.env }
    );
    if (typeof child.unref === "function") child.unref();
  } finally {
    closeSync(logFd);
  }
  return { action: "spawned", pid: child?.pid ?? null, idleTimeoutSec };
}
