// Unity Accelerator の非サービス・オンデマンド起動／停止／死活監視コントローラ。
//
// 設計要点:
//   - Windows サービスに頼らず `unity-accelerator run --persist <persistDir>` を直接起動する
//   - 起動前に unity-accelerator.cfg を同期し、起動後は TCP ポート（127.0.0.1:10080）到達まで待機する
//   - 二重起動を禁止（bbolt ロック競合防止）: 既に稼働中なら再利用する
//   - 停止はリースロック内で安全判定（残存リース 0 件 && 稼働中 Unity.exe 0 件）を通過した場合のみ実行
//
// 依存なし（Node 標準のみ）。

import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname } from "node:path";
import { DEFAULT_READY_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS } from "./constants.mjs";
import { acceleratorCfgPath, buildAcceleratorCfg, readJsonStrict, writeJsonAtomic } from "./config.mjs";
import {
  acquireLease,
  defaultIsPidAlive,
  defaultListUnityProcesses,
  evaluateStopSafety,
  releaseLease,
  withLeaseLock,
} from "./leases.mjs";
/* global process, setTimeout */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** TCP ポートが接続を受け付けるかを確認する。 */
export function defaultProbeTcp(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** HTTP /api/agent-health を照会する（取得できなければ null）。 */
export function defaultProbeAgentHealth(host, httpPort, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port: httpPort, path: "/api/agent-health", timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(body);
          } catch {
            parsed = body.trim() || null;
          }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode, body: parsed });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

// `unity-accelerator run` は待ち受け本体の子プロセス（`tool wrun`）を起こす。Windows で親だけを
// TerminateProcess すると子がポートを握ったまま残るため、プロセスツリーごと終わらせる。
export function defaultKillProcess(pid, { platform = process.platform } = {}) {
  if (platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      return true;
    } catch {
      // 既に居ない、または taskkill が使えない。下の process.kill で判定する。
    }
  }
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    if (platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    }
    throw err;
  }
}

export function readServerState(paths) {
  try {
    return readJsonStrict(paths.serverStatePath);
  } catch {
    return null;
  }
}

export function clearServerState(paths) {
  if (existsSync(paths.serverStatePath)) {
    rmSync(paths.serverStatePath, { force: true });
  }
}

/** Accelerator サーバーの現在状態を調べる。 */
export async function getServerStatus(paths, config, deps = {}) {
  const isPidAlive = deps.isPidAlive || defaultIsPidAlive;
  const probeTcp = deps.probeTcp || defaultProbeTcp;
  const probeHealth = deps.probeHealth || defaultProbeAgentHealth;

  const state = readServerState(paths);
  const pidAlive = state && Number.isInteger(state.pid) ? isPidAlive(state.pid) : false;
  const tcpOpen = await probeTcp(config.host, config.port);
  const health = tcpOpen ? await probeHealth(config.host, config.httpPort) : null;

  let status = "stopped";
  if (pidAlive && tcpOpen) status = "running";
  else if (pidAlive && !tcpOpen) status = "starting-or-unhealthy";
  else if (!pidAlive && tcpOpen) status = "running-external";
  else if (state && !pidAlive) status = "stale-state";

  return {
    status,
    running: status === "running" || status === "running-external",
    managed: pidAlive,
    pid: pidAlive ? state.pid : null,
    stalePid: state && !pidAlive ? state.pid : null,
    endpoint: `${config.host}:${config.port}`,
    httpUrl: `http://${config.host}:${config.httpPort}`,
    tcpOpen,
    health,
    startedAt: pidAlive ? state.startedAt : null,
  };
}

/** 起動前に unity-accelerator.cfg を最新設定で同期する（未作成なら生成）。 */
function ensureAcceleratorCfgSynced(config) {
  mkdirSync(config.persistDir, { recursive: true });
  mkdirSync(config.cacheDir, { recursive: true });
  const cfgPath = acceleratorCfgPath(config);
  const existing = existsSync(cfgPath) ? readJsonStrict(cfgPath) : {};
  const next = buildAcceleratorCfg(config, existing);
  writeJsonAtomic(cfgPath, next);
  return cfgPath;
}

/**
 * バイナリの起動引数を作成する。
 * テスト用スタブ（.mjs / .js）を binaryPath に渡した場合は `node <stub> run --persist <dir>` で起動できる。
 */
export function buildSpawnCommand(config) {
  const isNodeScript = /\.(mjs|cjs|js)$/i.test(config.binaryPath);
  if (isNodeScript) {
    return {
      command: process.execPath,
      args: [config.binaryPath, "run", "--persist", config.persistDir],
    };
  }
  return {
    command: config.binaryPath,
    args: ["run", "--persist", config.persistDir],
  };
}

/** 非サービス・オンデマンド起動（冪等）。 */
export async function startServer(paths, config, opts = {}) {
  const {
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    probeTcp = defaultProbeTcp,
    probeHealth = defaultProbeAgentHealth,
    spawnFn = spawn,
  } = opts;

  return withLeaseLock(
    paths.leasesLockPath,
    async () => {
      const current = await getServerStatus(paths, config, { isPidAlive, probeTcp, probeHealth });
      if (current.running) {
        return {
          action: "already-running",
          ...current,
        };
      }
      if (current.status === "stale-state") {
        clearServerState(paths);
      }

      const looksLikePath = /[\\/]/.test(config.binaryPath);
      if (looksLikePath && !existsSync(config.binaryPath)) {
        throw new Error(
          `Unity Accelerator バイナリが見つかりません: ${config.binaryPath}\n` +
            "先に `install plan` で導入手順を確認するか、`config set --binary <パス>` で配置先を指定してください。"
        );
      }

      ensureAcceleratorCfgSynced(config);
      mkdirSync(dirname(paths.logPath), { recursive: true });

      const { command, args } = buildSpawnCommand(config);
      const logFd = openSync(paths.logPath, "a");
      let child;
      let earlyExit = null;
      try {
        child = spawnFn(command, args, {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          windowsHide: true,
          env: {
            ...process.env,
            UNITY_ACCELERATOR_PERSIST: config.persistDir,
          },
        });
        child.once("exit", (code, signal) => {
          earlyExit = { code, signal };
        });
        child.once("error", (err) => {
          earlyExit = { error: err.message };
        });
        if (typeof child.unref === "function") child.unref();
      } finally {
        closeSync(logFd);
      }

      if (!child || !Number.isInteger(child.pid)) {
        throw new Error(`Unity Accelerator プロセスの起動に失敗しました: ${command}`);
      }

      const deadline = now() + readyTimeoutMs;
      let ready = false;
      while (now() < deadline) {
        if (earlyExit) {
          throw new Error(
            `Unity Accelerator が起動直後に終了しました（detail=${JSON.stringify(earlyExit)}）。ログを確認してください: ${paths.logPath}`
          );
        }
        if (await probeTcp(config.host, config.port, 500)) {
          ready = true;
          break;
        }
        await sleep(100);
      }

      if (!ready) {
        try {
          defaultKillProcess(child.pid);
        } catch {
          // ignore
        }
        throw new Error(
          `Unity Accelerator の待機ポート ${config.host}:${config.port} が ${readyTimeoutMs}ms 以内に応答しませんでした。ログ: ${paths.logPath}`
        );
      }

      const state = {
        pid: child.pid,
        binaryPath: config.binaryPath,
        persistDir: config.persistDir,
        host: config.host,
        port: config.port,
        httpPort: config.httpPort,
        startedAt: new Date(now()).toISOString(),
      };
      writeJsonAtomic(paths.serverStatePath, state);
      const health = await probeHealth(config.host, config.httpPort);

      return {
        action: "started",
        status: "running",
        running: true,
        managed: true,
        pid: child.pid,
        endpoint: `${config.host}:${config.port}`,
        httpUrl: `http://${config.host}:${config.httpPort}`,
        health,
        logPath: paths.logPath,
      };
    },
    { now, isPidAlive }
  );
}

/** 安全判定を通過した場合のみ Accelerator を停止する。 */
export async function stopServer(paths, config, opts = {}) {
  const {
    ignoreUnity = false,
    force = false,
    stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    probeTcp = defaultProbeTcp,
    probeHealth = defaultProbeAgentHealth,
    killProcess = defaultKillProcess,
    listUnityProcesses = defaultListUnityProcesses,
  } = opts;

  return withLeaseLock(
    paths.leasesLockPath,
    async () => {
      const safety = evaluateStopSafety(paths, {
        ignoreUnity,
        force,
        reap: true,
        now,
        isPidAlive,
        listUnityProcesses,
      });

      const current = await getServerStatus(paths, config, { isPidAlive, probeTcp, probeHealth });
      if (!current.running) {
        if (current.status === "stale-state") clearServerState(paths);
        return {
          action: "already-stopped",
          blocked: false,
          running: false,
          reaped: safety.reaped,
          activeLeases: safety.activeLeases,
          unityProcesses: safety.unityProcesses,
        };
      }

      if (!safety.allowed) {
        return {
          action: "kept-running",
          blocked: true,
          running: true,
          pid: current.pid,
          reason: safety.reason,
          reaped: safety.reaped,
          activeLeases: safety.activeLeases,
          unityProcesses: safety.unityProcesses,
        };
      }

      if (!current.managed) {
        return {
          action: "kept-running",
          blocked: true,
          running: true,
          pid: null,
          reason: `${config.host}:${config.port} は本ツール管理外のプロセスがリッスンしているため停止しません。`,
          reaped: safety.reaped,
          activeLeases: safety.activeLeases,
          unityProcesses: safety.unityProcesses,
        };
      }

      const pid = current.pid;
      killProcess(pid);

      const deadline = now() + stopTimeoutMs;
      while (now() < deadline) {
        const alive = isPidAlive(pid);
        const open = await probeTcp(config.host, config.port, 300);
        if (!alive && !open) break;
        await sleep(100);
      }

      const stillAlive = isPidAlive(pid);
      if (stillAlive && process.platform === "win32") {
        try {
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          // ignore
        }
      }

      clearServerState(paths);
      return {
        action: "stopped",
        blocked: false,
        running: false,
        pid,
        reaped: safety.reaped,
        activeLeases: safety.activeLeases,
        unityProcesses: safety.unityProcesses,
      };
    },
    { now, isPidAlive }
  );
}

/**
 * ワンストップ操作: リースを取得し、必要なら Accelerator をオンデマンド起動する。
 * 起動に失敗した場合は取得したリースをロールバックする（ゴミリースを残さない）。
 */
export async function acquireAndStart(paths, config, leaseOpts, processOpts = {}) {
  const leaseResult = await acquireLease(paths, leaseOpts);
  if (processOpts.noStart) {
    return { lease: leaseResult, server: { action: "skipped-start" } };
  }
  try {
    const server = await startServer(paths, config, processOpts);
    return { lease: leaseResult, server };
  } catch (err) {
    await releaseLease(paths, {
      leaseId: leaseOpts.leaseId,
      now: leaseOpts.now,
      isPidAlive: leaseOpts.isPidAlive,
    }).catch(() => {});
    throw err;
  }
}

/**
 * ワンストップ操作: リースを解放し、安全条件を満たす場合のみ Accelerator を停止する。
 */
export async function releaseAndMaybeStop(paths, config, releaseOpts, processOpts = {}) {
  const leaseResult = await releaseLease(paths, releaseOpts);
  if (processOpts.noStop) {
    return { lease: leaseResult, server: { action: "skipped-stop" } };
  }
  const server = await stopServer(paths, config, processOpts);
  return { lease: leaseResult, server };
}
