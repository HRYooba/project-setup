// unity-accelerator: CLI 結合テスト（status / config set / cache clear / install plan / 廃止サブコマンド）。
// サービス・バイナリ・レジストリ・ユーザー環境変数はモック環境変数で差し替え、待ち受けは空きポートのスタブで立てる。

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
/* global process */

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "skills", "setup-unity", "accelerator", "cli.mjs");

function listen(server) {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen(server.address().port));
  });
}

function close(server) {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

/** Accelerator の待ち受け（gRPC は TCP が開いているだけ、HTTP は agent-health と metrics を返す）を模す。 */
async function startStub() {
  const tcp = createTcpServer((socket) => socket.destroy());
  const http = createHttpServer((req, res) => {
    if (req.url === "/api/agent-health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"version":"stub"}');
      return;
    }
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("# HELP x\nunity_cache_hit_total 3\nunity_cache_miss_total 1\n");
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listen(tcp);
  const httpPort = await listen(http);
  return { port, httpPort, stop: async () => Promise.all([close(tcp), close(http)]) };
}

async function freePort() {
  const s = createTcpServer();
  const port = await listen(s);
  await close(s);
  return port;
}

let root;
before(() => {
  root = mkdtempSync(join(tmpdir(), "ua-cli-"));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeHome(name) {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  return home;
}

function runCli(args, { home, service = "running", binary = "C:\\fake\\unity-accelerator.exe", persist } = {}) {
  const env = {
    ...process.env,
    UNITY_ACCELERATOR_HOME: home,
    UNITY_ACCELERATOR_MOCK_REGISTRY: join(home, "registry.json"),
    UNITY_ACCELERATOR_MOCK_SERVICE: service,
    UNITY_ACCELERATOR_MOCK_SERVICE_PERSIST: persist ?? join(home, "persist"),
    UNITY_ACCELERATOR_MOCK_BINARY: binary,
  };
  return new Promise((resolveRun) => {
    execFile(process.execPath, [CLI, ...args], { env, windowsHide: true }, (err, stdout, stderr) => {
      resolveRun({ code: err ? err.code : 0, stdout, stderr, json: tryJson(stdout) });
    });
  });
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function configure(home, port, httpPort, extra = {}) {
  const set = await runCli(["config", "set", "--port", String(port), "--http-port", String(httpPort), "--json"], { home, ...extra });
  assert.equal(set.code, 0, set.stderr);
  const prefs = await runCli(["editor-prefs", "apply", "--json"], { home, ...extra });
  assert.equal(prefs.code, 0, prefs.stderr);
  return set.json;
}

test("status: サービス稼働中・cfg 一致・待ち受け中・グローバル設定一致なら configured", async () => {
  const home = makeHome("configured");
  const stub = await startStub();
  try {
    await configure(home, stub.port, stub.httpPort);
    const res = await runCli(["status", "--json"], { home });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.diagnosis.state, "configured", JSON.stringify(res.json.diagnosis.missing));
    assert.equal(res.json.server.running, true);
    assert.equal(res.json.server.health.statusCode, 200);
    assert.equal(res.json.service.startType, "AUTO_START");
  } finally {
    await stub.stop();
  }
});

test("status: サービスが無効化されていれば partial で service-not-running を挙げる", async () => {
  const home = makeHome("disabled");
  const port = await freePort();
  await configure(home, port, await freePort(), { service: "disabled" });
  const res = await runCli(["status", "--json"], { home, service: "disabled" });
  assert.equal(res.json.diagnosis.state, "partial");
  assert.deepEqual(
    res.json.diagnosis.missing.map((m) => m.code),
    ["service-not-running"]
  );
});

test("status: 別 IP の Cache Server が Enabled なら external-conflict（サービス稼働は競合にしない）", async () => {
  const home = makeHome("foreign");
  const stub = await startStub();
  try {
    await configure(home, stub.port, stub.httpPort);
    const forced = await runCli(["editor-prefs", "apply", "--endpoint", "10.0.0.25:10080", "--force", "--json"], { home });
    assert.equal(forced.code, 0, forced.stderr);
    const res = await runCli(["status", "--json"], { home });
    assert.equal(res.json.diagnosis.state, "external-conflict");
    assert.deepEqual(
      res.json.diagnosis.conflicts.map((c) => c.code),
      ["external-editor-prefs"]
    );
    // 管理外の設定は --force なしでは上書きしない
    const guarded = await runCli(["editor-prefs", "apply", "--json"], { home });
    assert.equal(guarded.code, 2);
    assert.equal(guarded.json.blocked, true);
  } finally {
    await stub.stop();
  }
});

async function isPortOpen(port) {
  const { connect } = await import("node:net");
  return new Promise((resolveProbe) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolveProbe(true);
    });
    socket.once("error", () => resolveProbe(false));
  });
}

test("status: 何も無ければ not-installed、既定ポートをサービス以外が使っていれば external-listener", async () => {
  // 未導入の判定は既定エンドポイント 127.0.0.1:10080 を見るため、このマシンの実際の占有状況で期待が分かれる。
  const home = makeHome("empty");
  const res = await runCli(["status", "--json"], { home, service: "none", binary: "missing" });
  if (await isPortOpen(10080)) {
    assert.equal(res.json.diagnosis.state, "external-conflict");
    assert.deepEqual(
      res.json.diagnosis.conflicts.map((c) => c.code),
      ["external-listener"]
    );
  } else {
    assert.equal(res.json.diagnosis.state, "not-installed");
  }
});

test("config set: 既定は 127.0.0.1:10080 / HTTP 18080 / 50 GiB / 40 GiB で cfg を書き、CDP を無効にする", async () => {
  const home = makeHome("defaults");
  const res = await runCli(["config", "set", "--max-gb", "50", "--evict-gb", "40", "--json"], { home, service: "none" });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.json.config.host, "127.0.0.1");
  assert.equal(res.json.config.port, 10080);
  assert.equal(res.json.config.httpPort, 18080);
  const cfg = JSON.parse(readFileSync(res.json.acceleratorConfigPath, "utf8"));
  assert.equal(cfg.IP, "127.0.0.1");
  assert.equal(cfg.ProtobufPort, 10080);
  assert.equal(cfg.HTTPPort, 18080);
  assert.equal(cfg.CDPOptIn, false);
  assert.equal(res.json.acceleratorConfigChanged, true);
  assert.equal(res.json.restartRequired, false, "サービスが居なければ再起動を案内しない");
});

test("config set: サービス稼働中に cfg が変わったときだけ Restart-Service を案内する", async () => {
  const home = makeHome("restart");
  const first = await runCli(["config", "set", "--json"], { home });
  assert.equal(first.json.restartRequired, true);
  assert.equal(first.json.restartCommand, "Restart-Service UnityAccelerator");
  const text = await runCli(["config", "set"], { home });
  assert.doesNotMatch(text.stdout, /Restart-Service/, "変更なしでも再起動を案内した");
  const second = await runCli(["config", "set", "--json"], { home });
  assert.equal(second.json.acceleratorConfigChanged, false);
  assert.equal(second.json.restartRequired, false);
});

test("別 --persist で運用中のサービスは external-conflict で、config set は --force なしでは cfg を書かない", async () => {
  const home = makeHome("foreign-persist");
  const shared = join(home, "shared-persist");
  mkdirSync(shared, { recursive: true });
  const sharedCfg = join(shared, "unity-accelerator.cfg");
  const original = '{"IP":"0.0.0.0","ProtobufPort":10080,"HTTPPort":80}';
  writeFileSync(sharedCfg, original);
  const env = { home, persist: shared };

  const status = await runCli(["status", "--json"], { ...env, service: "none", binary: "missing" });
  assert.equal(status.code, 0, status.stderr);
  const foreign = await runCli(["status", "--json"], env);
  assert.equal(foreign.json.diagnosis.state, "external-conflict");
  assert.ok(foreign.json.diagnosis.conflicts.some((c) => c.code === "external-service-persist"));

  for (const args of [["config", "set", "--json"], ["config", "set", "--persist-dir", shared, "--json"]]) {
    const blocked = await runCli(args, env);
    assert.equal(blocked.code, 2, args.join(" "));
    assert.equal(blocked.json.conflict, "external-service-persist");
    assert.equal(readFileSync(sharedCfg, "utf8"), original, "--force なしで共有側の cfg を書き換えた");
  }
  assert.ok(!existsSync(join(home, "manager.json")), "--force なしで manager.json を書いた");

  const forced = await runCli(["config", "set", "--persist-dir", shared, "--force", "--json"], env);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(JSON.parse(readFileSync(sharedCfg, "utf8")).IP, "127.0.0.1");
  assert.equal(forced.json.restartRequired, true);

  // 管理下へ移した後は同じ persist なので、--force なしの config set も通る
  const after = await runCli(["config", "set", "--json"], env);
  assert.equal(after.code, 0, after.stderr);
});

test("cache clear: 待ち受け中は拒否し、止まっていれば中身だけ消す", async () => {
  const home = makeHome("clear");
  const stub = await startStub();
  const cacheDir = join(home, "cache");
  mkdirSync(join(cacheDir, "sub"), { recursive: true });
  writeFileSync(join(cacheDir, "sub", "a.bin"), "x".repeat(1024));
  try {
    await configure(home, stub.port, stub.httpPort);
    const blocked = await runCli(["cache", "clear", "--json"], { home });
    assert.equal(blocked.code, 2);
    assert.equal(blocked.json.blocked, true);
    assert.match(blocked.json.reason, /Stop-Service UnityAccelerator/);
    assert.ok(existsSync(join(cacheDir, "sub", "a.bin")), "稼働中に消した");
  } finally {
    await stub.stop();
  }
  // cfg の変更が未反映でサービスが別ポートを開いている状態: 期待ポートは閉じていてもサービス稼働中なら消さない
  const serviceOnly = await runCli(["cache", "clear", "--json"], { home, service: "running" });
  assert.equal(serviceOnly.code, 2);
  assert.equal(serviceOnly.json.blocked, true);
  assert.match(serviceOnly.json.reason, /サービス "UnityAccelerator"/);
  assert.ok(existsSync(join(cacheDir, "sub", "a.bin")), "サービス稼働中に消した");

  const dry = await runCli(["cache", "clear", "--dry-run", "--json"], { home, service: "auto-stopped" });
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.cleared, false);
  assert.ok(existsSync(join(cacheDir, "sub", "a.bin")), "dry-run で消した");

  const cleared = await runCli(["cache", "clear", "--json"], { home, service: "auto-stopped" });
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.equal(cleared.json.cleared, true);
  assert.equal(cleared.json.reclaimedBytes, 1024);
  assert.ok(existsSync(cacheDir), "キャッシュディレクトリ自体は残す");
  assert.ok(!existsSync(join(cacheDir, "sub")));
});

test("install plan: unattended 導入の引数とサービス自動起動・再起動の手順を出す", async () => {
  const home = makeHome("plan");
  const res = await runCli(["install", "plan", "--json"], { home, service: "none", binary: "missing" });
  assert.equal(res.code, 0, res.stderr);
  const all = res.json.steps.map((s) => s.command).join("\n");
  for (const arg of [
    "'--mode','unattended'",
    "'--tls-config','none'",
    "'--enable-cdp','false'",
    "'--admin-username','local'",
    "'--admin-password',$pw",
  ]) {
    assert.ok(all.includes(arg), `install plan に ${arg} が無い`);
  }
  assert.ok(all.includes(`'--storage-dir','"${join(home, "persist")}"'`));
  assert.match(all, /sc\.exe config UnityAccelerator start= auto; Start-Service UnityAccelerator/);
  assert.match(all, /Restart-Service UnityAccelerator/);
  assert.match(all, /config set .*--max-gb 50 --evict-gb 40/);
  assert.doesNotMatch(all, /start= disabled|Stop-Service/, "サービスを止める手順が残っている");
});

test("廃止したオンデマンド運用のサブコマンドとオプションは受け付けない", async () => {
  const home = makeHome("removed");
  for (const cmd of ["acquire", "release", "start", "stop", "leases", "_watchdog"]) {
    const res = await runCli([cmd], { home, service: "none" });
    assert.equal(res.code, 1, cmd);
    assert.match(res.stderr, /不明なコマンドです/, cmd);
  }
  const opt = await runCli(["config", "set", "--idle-timeout-sec", "60"], { home, service: "none" });
  assert.equal(opt.code, 1);
  assert.match(opt.stderr, /不明なオプションです: --idle-timeout-sec/);
});
