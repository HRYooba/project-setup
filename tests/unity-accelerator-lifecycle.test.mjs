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
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.mjs";
/* global process */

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

const tcpServer = net.createServer((socket) => {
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
    assert.equal(JSON.parse(runCli(["editor-prefs", "status", "--json"], baseEnv)).enabled, false);

    const appliedPref = JSON.parse(runCli(["editor-prefs", "apply", "--json"], baseEnv));
    assert.equal(appliedPref.changed, true);
    assert.equal(appliedPref.after.enabled, true);
    assert.equal(appliedPref.after.endpoint, `127.0.0.1:${protoPort}`);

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

    const plan = JSON.parse(runCli(["install", "plan", "--json"], baseEnv));
    assert.equal(plan.steps.length, 5);
    assert.match(plan.downloadUrl, /unity-accelerator-v1\.6\.19/);
    assert.match(plan.steps[4].command, /skills\/setup-unity\/accelerator\/cli\.mjs/);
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

  // 1. not-installed
  const sNotInstalled = JSON.parse(runCli(["status", "--json"], commonEnv));
  assert.equal(sNotInstalled.diagnosis.state, "not-installed");
  assert.equal(sNotInstalled.diagnosis.action, "install-all");

  // 2. partial（バイナリのみ存在）
  const sPartial = JSON.parse(
    runCli(["status", "--json"], { ...commonEnv, UNITY_ACCELERATOR_MOCK_BINARY: "C:\\fake\\unity-accelerator.exe" })
  );
  assert.equal(sPartial.diagnosis.state, "partial");
  assert.equal(sPartial.diagnosis.action, "apply-missing");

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
