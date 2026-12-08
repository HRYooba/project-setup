// unity-accelerator: スタブ Accelerator サーバ + 模擬レジストリを用いた CLI 結合テスト。
//
// ライブのホスト環境（Windows レジストリ・Windows サービス・実 Unity Editor・本番ポート 10080）には
// 一切触れず、一時ディレクトリと空きエフェメラルポート上で以下を検証する:
//   - config set / show
//   - editor-prefs status / apply (--dry-run 含む) / disable
//   - Bot A acquire（自動起動）→ Bot B acquire（既存再利用）→ Bot A release（継続稼働）
//     → 異常終了 Bot C の陳腐化リース自動回収 → Bot B release（安全停止）
//   - 稼働中 Unity.exe ガードによる停止抑止
//   - cache status（Prometheus /metrics 含む）と cache clean の稼働中ガード／停止後清掃
//   - install plan の読み取り専用出力

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.mjs";
/* global process, setTimeout */

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "skills", "setup-unity", "accelerator", "cli.mjs");

/** テスト専用の空き loopback ポートを 1 つ確保して返す。 */
function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * unity-accelerator.exe 互換の最小スタブ（Node .mjs）。
 * `run --persist <dir>` を受け取り、unity-accelerator.cfg の IP / ProtobufPort / HTTPPort を読んで待ち受ける。
 */
function createStubAcceleratorBinary(dir) {
  const stubPath = join(dir, "stub-accelerator.mjs");
  const code = `
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";

const args = process.argv.slice(2);
const pIdx = args.indexOf("--persist");
const persistDir = pIdx !== -1 ? args[pIdx + 1] : process.env.UNITY_ACCELERATOR_PERSIST;
const cfg = JSON.parse(readFileSync(join(persistDir, "unity-accelerator.cfg"), "utf8"));

// 死活確認の接続は即 destroy されるので RST が返る。拾わないとスタブが落ちる。
const tcpServer = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.end();
});
const httpServer = http.createServer((req, res) => {
  if (req.url === "/api/agent-health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", agentversion: "v1.6.19-stub" }));
    return;
  }
  if (req.url === "/metrics") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("accelerator_cache_hits_total 42\\naccelerator_cache_misses_total 3\\n");
    return;
  }
  res.writeHead(404);
  res.end();
});

tcpServer.listen(cfg.ProtobufPort, cfg.IP);
httpServer.listen(cfg.HTTPPort, cfg.IP);

const shutdown = () => {
  tcpServer.close();
  httpServer.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
  writeFileSync(stubPath, code, "utf8");
  return stubPath;
}

function runCli(args, env, { expectStatus = 0 } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  assert.equal(
    res.status,
    expectStatus,
    `CLI exit=${res.status} (expected ${expectStatus})\nargs: ${args.join(" ")}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  return res.stdout;
}

test("オンデマンド起動・複数 bot 共存・陳腐化リース回収・Unity ガード・キャッシュ・レジストリ結合検証", async () => {
  const home = tempDir("ua-e2e-home-");
  const stubDir = tempDir("ua-e2e-stub-");
  const stubBinary = createStubAcceleratorBinary(stubDir);
  const mockRegPath = join(home, "mock-registry.json");

  const protoPort = await allocateFreePort();
  const httpPort = await allocateFreePort();

  const baseEnv = {
    UNITY_ACCELERATOR_HOME: home,
    UNITY_ACCELERATOR_MOCK_REGISTRY: mockRegPath,
    UNITY_ACCELERATOR_MOCK_UNITY_PIDS: "none",
    UNITY_ACCELERATOR_MOCK_SERVICE: "disabled",
  };

  let startedPid = null;
  try {
    // 1. 設定生成（スタブバイナリ＋空きポート＋50 GiB 上限）
    const cfgRes = JSON.parse(
      runCli(
        [
          "config",
          "set",
          "--binary",
          stubBinary,
          "--port",
          String(protoPort),
          "--http-port",
          String(httpPort),
          "--max-gb",
          "50",
          "--json",
        ],
        baseEnv
      )
    );
    assert.equal(cfgRes.config.port, protoPort);
    assert.equal(cfgRes.config.httpPort, httpPort);
    assert.equal(cfgRes.acceleratorConfig.ProtobufPort, protoPort);

    // 2. Unity グローバル設定（dry-run → apply → status）
    const dryPref = JSON.parse(runCli(["editor-prefs", "apply", "--dry-run", "--json"], baseEnv));
    assert.equal(dryPref.dryRun, true);
    assert.equal(dryPref.importResultCaching.changed, true);
    const statusBefore = JSON.parse(runCli(["editor-prefs", "status", "--json"], baseEnv));
    assert.equal(statusBefore.enabled, false);
    assert.equal(statusBefore.importResultCaching.enabled, false);
    // モックレジストリ指定時はユーザー環境変数もファイルモックへ向く（実機の HKCU\Environment に触れない）
    assert.equal(statusBefore.importResultCaching.backend, "file-mock");

    const appliedPref = JSON.parse(runCli(["editor-prefs", "apply", "--json"], baseEnv));
    assert.equal(appliedPref.changed, true);
    assert.equal(appliedPref.after.enabled, true);
    assert.equal(appliedPref.after.endpoint, `127.0.0.1:${protoPort}`);
    assert.equal(appliedPref.importResultCaching.after.value, "1");
    assert.equal(JSON.parse(runCli(["editor-prefs", "apply", "--json"], baseEnv)).importResultCaching.changed, false);

    // 3. Bot A が acquire → スタブ Accelerator が自動起動し TCP/HTTP 到達
    const acqA = JSON.parse(
      runCli(
        ["acquire", "--id", "bot-a", "--pid", String(process.pid), "--owner", "orca-a", "--json"],
        baseEnv
      )
    );
    assert.equal(acqA.server.action, "started");
    assert.equal(acqA.server.health.ok, true);
    assert.equal(acqA.server.health.body.agentversion, "v1.6.19-stub");
    startedPid = acqA.server.pid;

    // 4. Bot B が acquire → 既存プロセスを再利用（二重起動しない）
    const acqB = JSON.parse(
      runCli(
        ["acquire", "--id", "bot-b", "--pid", String(process.pid), "--owner", "orca-b", "--json"],
        baseEnv
      )
    );
    assert.equal(acqB.server.action, "already-running");
    assert.equal(acqB.server.pid, startedPid);
    assert.equal(acqB.lease.activeLeases.length, 2);

    // 5. キャッシュへダミーファイルを置いて cache status & 稼働中 cache clean 拒否を検証
    const cacheDir = cfgRes.config.cacheDir;
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, "artifact.bin"), "x".repeat(4096), "utf8");

    const cacheRunning = JSON.parse(runCli(["cache", "status", "--json"], baseEnv));
    assert.equal(cacheRunning.fileCount, 1);
    assert.equal(cacheRunning.usedBytes, 4096);
    assert.equal(cacheRunning.headroomFits417GbArtifact, true);
    assert.equal(cacheRunning.metrics.accelerator_cache_hits_total, 42);

    const cleanBlocked = JSON.parse(
      runCli(["cache", "clean", "--json"], baseEnv, { expectStatus: 2 })
    );
    assert.equal(cleanBlocked.blocked, true);

    // 6. Bot A 解放 → Bot B が残存するため停止されない
    const relA = JSON.parse(runCli(["release", "--id", "bot-a", "--json"], baseEnv));
    assert.equal(relA.server.action, "kept-running");
    assert.equal(relA.server.blocked, true);
    assert.equal(relA.lease.activeLeases.length, 1);

    // 7. 異常終了した Bot C の陳腐化リースを人工配置し、Unity 稼働中ガードも検証
    writeFileSync(
      join(home, "runtime", "leases", "bot-c-crashed.json"),
      JSON.stringify({
        leaseId: "bot-c-crashed",
        pid: 999999,
        owner: "crashed",
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
      "utf8"
    );

    // Unity が稼働中なら Bot B 解放後も停止しない（ただし bot-c-crashed は自動回収される）
    const relBWithUnity = JSON.parse(
      runCli(["release", "--id", "bot-b", "--json"], {
        ...baseEnv,
        UNITY_ACCELERATOR_MOCK_UNITY_PIDS: "88888",
      })
    );
    assert.equal(relBWithUnity.lease.activeLeases.length, 0);
    assert.ok(relBWithUnity.lease.reaped.some((r) => r.leaseId === "bot-c-crashed" && r.reason === "dead-pid"));
    assert.equal(relBWithUnity.server.action, "kept-running");
    assert.match(relBWithUnity.server.reason, /Unity Editor が 1 件/);

    // 8. Unity 終了後の stop → 正常停止
    const stopped = JSON.parse(runCli(["stop", "--json"], baseEnv));
    assert.equal(stopped.action, "stopped");
    assert.equal(stopped.running, false);
    startedPid = null;

    // 9. 停止後の cache clean（dry-run → 実行）
    const cleanDry = JSON.parse(runCli(["cache", "clean", "--dry-run", "--json"], baseEnv));
    assert.equal(cleanDry.dryRun, true);
    assert.equal(cleanDry.reclaimedBytes, 4096);
    assert.equal(readFileSync(join(cacheDir, "artifact.bin"), "utf8").length, 4096);

    const cleanReal = JSON.parse(runCli(["cache", "clean", "--json"], baseEnv));
    assert.equal(cleanReal.cleaned, true);
    assert.equal(cleanReal.reclaimedBytes, 4096);

    // 10. editor-prefs disable と install plan（読み取り専用）
    const disabled = JSON.parse(runCli(["editor-prefs", "disable", "--clear-endpoint", "--json"], baseEnv));
    assert.equal(disabled.after.enabled, false);
    assert.equal(disabled.after.endpoint, null);
    assert.equal(disabled.importResultCaching.changed, true);
    assert.equal(disabled.importResultCaching.after.value, null);

    const plan = JSON.parse(runCli(["install", "plan", "--json"], baseEnv));
    assert.equal(plan.steps.length, 5);
    assert.match(plan.downloadUrl, /unity-accelerator-v1\.6\.19/);
    assert.match(plan.steps[4].command, /skills\/setup-unity\/accelerator\/cli\.mjs/);
    // v1.6.19 の unattended は管理者資格情報が必須。パスワードは実行時の乱数で、固定値を埋めない
    assert.match(plan.steps[1].command, /'--admin-username','local','--admin-password',\$pw/);
    assert.match(plan.steps[1].command, /RandomNumberGenerator/);
    assert.match(plan.steps[1].command, /Start-Process -Wait/);
    // sc.exe はサービス名で指定する（表示名では 1060）
    assert.match(plan.steps[2].command, /sc\.exe config UnityAccelerator start= disabled/);
  } finally {
    if (startedPid) {
      try {
        process.kill(startedPid, "SIGTERM");
      } catch {
        // already exited
      }
    }
  }
});

test("CLI 4 分岐診断（not-installed / partial / configured / external-conflict）と保護ガード（--force）", async () => {
  const home = tempDir("ua-diag-cli-");
  const mockRegPath = join(home, "mock-reg.json");
  const protoPort = await allocateFreePort();
  const httpPort = await allocateFreePort();

  const commonEnv = {
    UNITY_ACCELERATOR_HOME: home,
    UNITY_ACCELERATOR_MOCK_REGISTRY: mockRegPath,
    UNITY_ACCELERATOR_MOCK_UNITY_PIDS: "none",
    UNITY_ACCELERATOR_MOCK_SERVICE: "none",
    UNITY_ACCELERATOR_MOCK_BINARY: "missing",
  };

  // manager.json が無い間は既定ポート 10080 を見る。この PC で本物の Accelerator が動いていれば、
  // それは管理外のリスナーとして競合に分類されるのが正しい（テストの都合で本物を止めない）。
  const defaultPortBusy = await probePort(10080);

  // 1. not-installed
  const sNotInstalled = JSON.parse(runCli(["status", "--json"], commonEnv));
  if (defaultPortBusy) {
    assert.equal(sNotInstalled.diagnosis.state, "external-conflict");
    assert.ok(sNotInstalled.diagnosis.conflicts.some((c) => c.code === "external-listener"));
  } else {
    assert.equal(sNotInstalled.diagnosis.state, "not-installed");
    assert.equal(sNotInstalled.diagnosis.action, "install-all");
  }

  // 2. partial（バイナリのみ存在）
  const sPartial = JSON.parse(
    runCli(["status", "--json"], { ...commonEnv, UNITY_ACCELERATOR_MOCK_BINARY: "C:\\fake\\unity-accelerator.exe" })
  );
  if (!defaultPortBusy) {
    assert.equal(sPartial.diagnosis.state, "partial");
    assert.equal(sPartial.diagnosis.action, "apply-missing");
  }

  // 3. 不足分を適用して configured へ到達
  runCli(
    ["config", "set", "--port", String(protoPort), "--http-port", String(httpPort), "--max-gb", "50", "--json"],
    { ...commonEnv, UNITY_ACCELERATOR_MOCK_SERVICE: "disabled" }
  );
  runCli(["editor-prefs", "apply", "--endpoint", `127.0.0.1:${protoPort}`, "--json"], commonEnv);

  const sConfigured = JSON.parse(
    runCli(["status", "--json"], {
      ...commonEnv,
      UNITY_ACCELERATOR_MOCK_BINARY: "C:\\fake\\unity-accelerator.exe",
      UNITY_ACCELERATOR_MOCK_SERVICE: "disabled",
    })
  );
  assert.equal(sConfigured.diagnosis.state, "configured");
  assert.equal(sConfigured.diagnosis.action, "skip-configured");

  // 4a. external-conflict（別 IP 共有サーバ有効化済み）→ editor-prefs apply は exit 2 でブロック、--force で上書き
  runCli(["editor-prefs", "apply", "--endpoint", "10.20.30.40:10080", "--force", "--json"], commonEnv);
  const sConflictIp = JSON.parse(
    runCli(["status", "--json"], {
      ...commonEnv,
      UNITY_ACCELERATOR_MOCK_BINARY: "C:\\fake\\unity-accelerator.exe",
      UNITY_ACCELERATOR_MOCK_SERVICE: "disabled",
    })
  );
  assert.equal(sConflictIp.diagnosis.state, "external-conflict");
  assert.ok(sConflictIp.diagnosis.conflicts.some((c) => c.code === "external-editor-prefs"));

  const blockedPref = JSON.parse(
    runCli(["editor-prefs", "apply", "--endpoint", `127.0.0.1:${protoPort}`, "--json"], commonEnv, { expectStatus: 2 })
  );
  assert.equal(blockedPref.blocked, true);
  assert.equal(blockedPref.existingEndpoint, "10.20.30.40:10080");
  assert.equal(blockedPref.importResultCaching.skipped, true);

  const forcedPref = JSON.parse(
    runCli(["editor-prefs", "apply", "--endpoint", `127.0.0.1:${protoPort}`, "--force", "--json"], commonEnv)
  );
  assert.equal(forcedPref.forced, true);
  assert.equal(forcedPref.after.endpoint, `127.0.0.1:${protoPort}`);

  // 4b. external-conflict（Windows サービス稼働中）→ config set は exit 2 でブロック、--force で許可
  const sConflictSvc = JSON.parse(
    runCli(["status", "--json"], {
      ...commonEnv,
      UNITY_ACCELERATOR_MOCK_BINARY: "C:\\fake\\unity-accelerator.exe",
      UNITY_ACCELERATOR_MOCK_SERVICE: "running",
    })
  );
  assert.equal(sConflictSvc.diagnosis.state, "external-conflict");
  assert.ok(sConflictSvc.diagnosis.conflicts.some((c) => c.code === "external-windows-service"));

  const blockedCfg = JSON.parse(
    runCli(
      ["config", "set", "--max-gb", "60", "--json"],
      { ...commonEnv, UNITY_ACCELERATOR_MOCK_SERVICE: "running" },
      { expectStatus: 2 }
    )
  );
  assert.equal(blockedCfg.blocked, true);

  const forcedCfg = JSON.parse(
    runCli(
      ["config", "set", "--max-gb", "60", "--force", "--json"],
      { ...commonEnv, UNITY_ACCELERATOR_MOCK_SERVICE: "running" }
    )
  );
  assert.equal(forcedCfg.config.maxCacheBytes, 60 * 1024 ** 3);
});

// ---- 固定パスのラッパー・PID なしリース・アイドル自動停止ウォッチドッグ ----

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function probePort(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitFor(check, { timeoutMs = 15_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

/** スタブ Accelerator 用の隔離ホームを作り、短いアイドル秒数で設定する。 */
async function setupIsolatedHome(prefix, { idleTimeoutSec }) {
  const home = tempDir(prefix);
  const stubBinary = createStubAcceleratorBinary(tempDir(`${prefix}stub-`));
  const protoPort = await allocateFreePort();
  const httpPort = await allocateFreePort();
  const env = {
    UNITY_ACCELERATOR_HOME: home,
    UNITY_ACCELERATOR_MOCK_REGISTRY: join(home, "mock-registry.json"),
    UNITY_ACCELERATOR_MOCK_UNITY_PIDS: "none",
    UNITY_ACCELERATOR_MOCK_SERVICE: "disabled",
  };
  runCli(
    [
      "config",
      "set",
      "--binary",
      stubBinary,
      "--port",
      String(protoPort),
      "--http-port",
      String(httpPort),
      "--idle-timeout-sec",
      String(idleTimeoutSec),
      "--json",
    ],
    env
  );
  return { home, env, protoPort };
}

/** テストが起こしたスタブ Accelerator とウォッチドッグを確実に落とす。 */
function killLeftovers(home, pids = []) {
  for (const file of ["server.json", "watchdog.json"]) {
    try {
      pids.push(JSON.parse(readFileSync(join(home, "runtime", file), "utf8")).pid);
    } catch {
      // 無い
    }
  }
  for (const pid of pids) {
    if (!Number.isInteger(pid)) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
}

test("config set は固定パスのラッパーと CLI の複製を置く（--dry-run は書かない・冪等・自ホームで動く・旧版は診断で検知）", () => {
  const home = tempDir("ua-wrapper-");
  // 既定ホームの囮。ラッパーが自分の置かれたホームを渡し損ねると、ここ（実運用なら %LOCALAPPDATA%）へ書く。
  const decoy = tempDir("ua-wrapper-decoy-");
  const env = {
    UNITY_ACCELERATOR_HOME: decoy,
    UNITY_ACCELERATOR_MOCK_REGISTRY: join(home, "mock-registry.json"),
    UNITY_ACCELERATOR_MOCK_UNITY_PIDS: "none",
    UNITY_ACCELERATOR_MOCK_SERVICE: "none",
    UNITY_ACCELERATOR_MOCK_BINARY: "missing",
  };
  const h = ["--home", home];
  const cmdPath = join(home, "bin", "unity-accel.cmd");
  const shPath = join(home, "bin", "unity-accel");

  const dry = JSON.parse(runCli(["config", "set", ...h, "--dry-run", "--json"], env));
  assert.equal(dry.wrapper.action, "created");
  assert.equal(dry.wrapper.dryRun, true);
  assert.equal(existsSync(cmdPath), false, "--dry-run でラッパーを書いた");
  assert.equal(existsSync(join(home, "app")), false, "--dry-run で CLI を複製した");

  const created = JSON.parse(runCli(["config", "set", ...h, "--json"], env));
  assert.equal(created.wrapper.action, "created");
  assert.equal(created.wrapper.current, true);
  assert.equal(created.wrapper.cmdPath, cmdPath);
  assert.ok(existsSync(shPath));
  assert.ok(existsSync(join(home, "app", "cli.mjs")));
  assert.ok(existsSync(join(home, "app", "lib", "watchdog.mjs")));
  // プラグインのキャッシュはバージョン別で動くので、ラッパーは絶対パスを埋めず app を相対で指す
  assert.match(readFileSync(cmdPath, "utf8"), /%~dp0\.\.\\app\\cli\.mjs" --home "%~dp0\.\."/);
  assert.match(readFileSync(shPath, "utf8"), /"\$here\/\.\.\/app\/cli\.mjs" --home "\$here\/\.\."/);

  assert.equal(JSON.parse(runCli(["config", "set", ...h, "--json"], env)).wrapper.action, "unchanged");

  // ラッパー経由の CLI は自分の置かれたホームで動く（既定ホーム＝囮には何も書かない）
  const viaWrapper = [];
  if (process.platform === "win32") viaWrapper.push(["cmd.exe", ["/d", "/c", cmdPath]]);
  if (spawnSync("sh", ["-c", "exit 0"]).status === 0) viaWrapper.push(["sh", [shPath]]);
  assert.ok(viaWrapper.length > 0, "ラッパーを実行できるシェルが無い");
  for (const [shell, prefix] of viaWrapper) {
    const id = `via-${shell.replace(/\W/g, "")}`;
    const res = spawnSync(shell, [...prefix, "acquire", "--id", id, "--no-start", "--json"], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 20_000,
    });
    assert.equal(res.status, 0, `${shell}: ${res.stderr}`);
    assert.equal(JSON.parse(res.stdout).lease.lease.leaseId, id);
    assert.ok(existsSync(join(home, "runtime", "leases", `${id}.json`)), `${shell}: 自ホームにリースが無い`);
  }
  assert.deepEqual(readdirSync(decoy), [], "ラッパーが既定ホームへ書いた");

  const fresh = JSON.parse(runCli(["status", ...h, "--json"], env));
  assert.equal(fresh.diagnosis.checks.wrapperCurrent, true);

  // プラグイン更新で CLI が変わった状態（複製のハッシュがずれる）は partial の wrapper として挙がる
  writeFileSync(join(home, "app", "runtime.json"), JSON.stringify({ sourceHash: "old" }), "utf8");
  const stale = JSON.parse(runCli(["status", ...h, "--json"], env));
  assert.equal(stale.wrapper.current, false);
  assert.ok(stale.diagnosis.missing.some((m) => m.code === "wrapper"));
  assert.equal(JSON.parse(runCli(["config", "set", ...h, "--json"], env)).wrapper.action, "updated");
});

test("ウォッチドッグ: --pid 無しで acquire して release を忘れても、TTL 切れの後アイドル秒数で自動停止する", async () => {
  // 配備先の CLAUDE.md が踏む経路（ラッパー経由の acquire は PID を持たない TTL だけのリース）。
  const { home, env, protoPort } = await setupIsolatedHome("ua-wd-pidless-", { idleTimeoutSec: 1 });
  const pids = [];
  try {
    const acq = JSON.parse(runCli(["acquire", "--id", "wt-a", "--ttl-min", "0.1", "--json"], env));
    assert.equal(acq.lease.lease.pid, null);
    assert.equal(acq.server.action, "started");
    assert.equal(acq.watchdog.action, "spawned");
    const watchdogPid = acq.watchdog.pid;
    pids.push(acq.server.pid, watchdogPid);

    // acquire した CLI はもう居ないが、リースは TTL の間は有効で、その間は止めない
    const listed = JSON.parse(runCli(["leases", "list", "--json"], env));
    assert.deepEqual(
      listed.activeLeases.map((l) => l.leaseId),
      ["wt-a"],
      "acquire した CLI の終了でリースが回収された"
    );
    await sleep(2500);
    assert.equal(await probePort(protoPort), true, "TTL 内なのに停止した");

    // release を呼ばない → TTL（6 秒）切れで回収 → アイドル 1 秒で停止
    assert.ok(await waitFor(async () => !(await probePort(protoPort)), { timeoutMs: 20_000 }), "自動停止しなかった");
    assert.ok(await waitFor(() => !isAlive(watchdogPid)), "停止後にウォッチドッグが残った");
    assert.equal(JSON.parse(runCli(["leases", "list", "--json"], env)).activeLeases.length, 0);
  } finally {
    killLeftovers(home, pids);
  }
});

test("ウォッチドッグ: release を呼ばずに作業プロセスが落ちても、アイドル秒数経過で自動停止して自身も終了する", async () => {
  const { home, env, protoPort } = await setupIsolatedHome("ua-wd-crash-", { idleTimeoutSec: 1 });
  const worker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const pids = [worker.pid];
  try {
    const acq = JSON.parse(runCli(["acquire", "--id", "crashy", "--pid", String(worker.pid), "--json"], env));
    assert.equal(acq.server.action, "started");
    assert.equal(acq.watchdog.action, "spawned");
    const watchdogPid = acq.watchdog.pid;
    pids.push(acq.server.pid, watchdogPid);

    // 作業プロセスが生きている（有効リースがある）間は止めない
    await sleep(2500);
    assert.equal(await probePort(protoPort), true, "有効リースがあるのに停止した");

    // release を呼ばずに作業プロセスが落ちる → 陳腐化リース回収 → アイドル 1 秒で停止
    worker.kill();
    assert.ok(await waitFor(async () => !(await probePort(protoPort))), "アイドル自動停止しなかった");
    assert.ok(await waitFor(() => !isAlive(watchdogPid)), "停止後にウォッチドッグが残った");
    assert.equal(existsSync(join(home, "runtime", "watchdog.json")), false);
    assert.equal(existsSync(join(home, "runtime", "server.json")), false);
  } finally {
    killLeftovers(home, pids);
  }
});

test("ウォッチドッグ: Unity.exe が稼働中なら止めず、明示 stop で Accelerator を止めるとウォッチドッグも終了する", async () => {
  const { home, env, protoPort } = await setupIsolatedHome("ua-wd-unity-", { idleTimeoutSec: 1 });
  const unityEnv = { ...env, UNITY_ACCELERATOR_MOCK_UNITY_PIDS: "88888" };
  const pids = [];
  try {
    const acq = JSON.parse(runCli(["acquire", "--id", "editor", "--json"], unityEnv));
    assert.equal(acq.watchdog.action, "spawned");
    const watchdogPid = acq.watchdog.pid;
    pids.push(acq.server.pid, watchdogPid);

    // 2 回目の acquire はウォッチドッグを増やさない
    const again = JSON.parse(runCli(["acquire", "--id", "editor-2", "--json"], unityEnv));
    assert.equal(again.watchdog.action, "already-running");
    assert.equal(again.watchdog.pid, watchdogPid);

    // リースを返しても Unity.exe が居る間は止めない
    runCli(["release", "--id", "editor", "--no-stop", "--json"], unityEnv);
    runCli(["release", "--id", "editor-2", "--no-stop", "--json"], unityEnv);
    await sleep(3000);
    assert.equal(await probePort(protoPort), true, "Unity.exe 稼働中に停止した");
    assert.equal(isAlive(watchdogPid), true);

    // 明示 stop → ウォッチドッグもクリーンに終了する
    const stopped = JSON.parse(runCli(["stop", "--ignore-unity", "--json"], unityEnv));
    assert.equal(stopped.action, "stopped");
    assert.ok(await waitFor(() => !isAlive(watchdogPid), { timeoutMs: 10_000 }), "明示 stop 後にウォッチドッグが残った");
    assert.equal(existsSync(join(home, "runtime", "watchdog.json")), false);
  } finally {
    killLeftovers(home, pids);
  }
});

test("ウォッチドッグ: 有効リースが残る間は止めず、release で即停止するとウォッチドッグも終了する", async () => {
  const { home, env, protoPort } = await setupIsolatedHome("ua-wd-lease-", { idleTimeoutSec: 1 });
  const pids = [];
  try {
    const acq = JSON.parse(runCli(["acquire", "--id", "job", "--json"], env));
    const watchdogPid = acq.watchdog.pid;
    pids.push(acq.server.pid, watchdogPid);

    await sleep(3000);
    assert.equal(await probePort(protoPort), true, "有効リースがあるのに停止した");

    const rel = JSON.parse(runCli(["release", "--id", "job", "--json"], env));
    assert.equal(rel.server.action, "stopped");
    assert.ok(await waitFor(() => !isAlive(watchdogPid), { timeoutMs: 10_000 }), "release 後にウォッチドッグが残った");
  } finally {
    killLeftovers(home, pids);
  }
});
