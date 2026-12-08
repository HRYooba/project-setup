// unity-accelerator: PC 側セットアップ 4 分岐診断（configured / external-conflict / partial / not-installed）のユニットテスト。

import assert from "node:assert/strict";
import { test } from "node:test";
import { GIB } from "../skills/setup-unity/accelerator/lib/constants.mjs";
import {
  SETUP_ACTION,
  SETUP_STATE,
  diagnoseSetupState,
} from "../skills/setup-unity/accelerator/lib/diagnose.mjs";

const BASE_CONFIG = {
  host: "127.0.0.1",
  port: 10080,
  httpPort: 18080,
  maxCacheBytes: 50 * GIB,
  evictUntilBytes: 40 * GIB,
  binaryPath: "C:\\Program Files\\Unity\\accelerator\\unity-accelerator.exe",
};

const WRAPPER_CMD = "C:\\ua\\bin\\unity-accel.cmd";
const WRAPPER_CURRENT = { installed: true, current: true, cmdPath: WRAPPER_CMD };
const WRAPPER_STALE = { installed: true, current: false, cmdPath: WRAPPER_CMD };
const WRAPPER_ABSENT = { installed: false, current: false, cmdPath: WRAPPER_CMD };

const IMPORT_CACHING_NAME = "UNITY_CACHE_SERVER_IMPORT_RESULT_CACHING_ENABLED";
const IMPORT_CACHING_ON = { supported: true, name: IMPORT_CACHING_NAME, value: "1", enabled: true };

const CONFIGURED_INPUT = {
  config: BASE_CONFIG,
  managerConfigExists: true,
  acceleratorConfig: { IP: "127.0.0.1", ProtobufPort: 10080, HTTPPort: 18080 },
  binary: { found: true, path: BASE_CONFIG.binaryPath },
  service: { supported: true, serviceName: "Unity Accelerator", installed: true, running: false, startType: "DISABLED" },
  server: { status: "stopped" },
  editorPrefs: { supported: true, enabled: true, endpoint: "127.0.0.1:10080" },
  importResultCaching: IMPORT_CACHING_ON,
  wrapper: WRAPPER_CURRENT,
};

test("分岐 1 (configured): バイナリあり・サービス無効・設定一致・グローバル設定一致・ラッパー現行ならスキップ", () => {
  const res = diagnoseSetupState(CONFIGURED_INPUT);

  assert.equal(res.state, SETUP_STATE.CONFIGURED);
  assert.equal(res.action, SETUP_ACTION.SKIP_CONFIGURED);
  assert.deepEqual(res.conflicts, []);
  assert.deepEqual(res.missing, []);
});

test("分岐 3 (partial): 他が揃っていてもラッパーが未配置・旧版なら wrapper だけを不足に挙げる", () => {
  for (const wrapper of [WRAPPER_ABSENT, WRAPPER_STALE, null]) {
    const res = diagnoseSetupState({ ...CONFIGURED_INPUT, wrapper });
    assert.equal(res.state, SETUP_STATE.PARTIAL, `wrapper=${JSON.stringify(wrapper)}`);
    assert.deepEqual(
      res.missing.map((m) => m.code),
      ["wrapper"]
    );
    assert.equal(res.checks.wrapperCurrent, false);
  }
});

test("分岐 3 (partial): 取り込み結果キャッシュ上書きの環境変数が 1 でなければ import-result-caching だけを不足に挙げる", () => {
  for (const value of [null, "0", "true"]) {
    const res = diagnoseSetupState({
      ...CONFIGURED_INPUT,
      importResultCaching: { supported: true, name: IMPORT_CACHING_NAME, value, enabled: false },
    });
    assert.equal(res.state, SETUP_STATE.PARTIAL, `value=${value}`);
    assert.deepEqual(
      res.missing.map((m) => m.code),
      ["import-result-caching"]
    );
    assert.equal(res.checks.importResultCachingEnabled, false);
  }
  // 自動設定できない OS では不足に数えない
  const unsupported = diagnoseSetupState({ ...CONFIGURED_INPUT, importResultCaching: { supported: false } });
  assert.equal(unsupported.state, SETUP_STATE.CONFIGURED);
});

test("分岐 2a (external-conflict): 別 IP の共有 Cache Server が Enabled なら上書きせず警告スキップ", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: false, path: BASE_CONFIG.binaryPath },
    service: { supported: true, serviceName: "Unity Accelerator", installed: false, running: false, startType: null },
    server: { status: "stopped" },
    editorPrefs: { supported: true, enabled: true, endpoint: "10.0.0.25:10080" },
  });

  assert.equal(res.state, SETUP_STATE.EXTERNAL_CONFLICT);
  assert.equal(res.action, SETUP_ACTION.SKIP_EXTERNAL_CONFLICT);
  assert.ok(res.conflicts.some((c) => c.code === "external-editor-prefs"));
});

test("分岐 2b (external-conflict): Windows サービスが稼働中または自動起動なら上書きせず警告スキップ", () => {
  const runningSvc = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: true,
    acceleratorConfig: { IP: "127.0.0.1", ProtobufPort: 10080 },
    binary: { found: true, path: BASE_CONFIG.binaryPath },
    service: { supported: true, serviceName: "Unity Accelerator", installed: true, running: true, startType: "AUTO_START" },
    server: { status: "running-external" },
    editorPrefs: { supported: true, enabled: true, endpoint: "127.0.0.1:10080" },
  });
  assert.equal(runningSvc.state, SETUP_STATE.EXTERNAL_CONFLICT);
  assert.ok(runningSvc.conflicts.some((c) => c.code === "external-windows-service"));

  const autoStoppedSvc = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: true, path: BASE_CONFIG.binaryPath },
    service: { supported: true, serviceName: "Unity Accelerator", installed: true, running: false, startType: "AUTO_START" },
    server: { status: "stopped" },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });
  assert.equal(autoStoppedSvc.state, SETUP_STATE.EXTERNAL_CONFLICT);
  assert.ok(autoStoppedSvc.conflicts.some((c) => c.code === "external-windows-service"));
});

test("分岐 2c (external-conflict): 未設定状態で管理外プロセスが 127.0.0.1:10080 を占有していれば競合", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: true, path: BASE_CONFIG.binaryPath },
    service: { supported: true, serviceName: "Unity Accelerator", installed: false, running: false, startType: null },
    server: { status: "running-external" },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });

  assert.equal(res.state, SETUP_STATE.EXTERNAL_CONFLICT);
  assert.ok(res.conflicts.some((c) => c.code === "external-listener"));
});

test("分岐 3 (partial): 競合なしでバイナリのみ導入済み等なら不足分のみ挙げる", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: true, path: BASE_CONFIG.binaryPath },
    service: { supported: true, serviceName: "Unity Accelerator", installed: true, running: false, startType: "DEMAND_START" },
    server: { status: "stopped" },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });

  assert.equal(res.state, SETUP_STATE.PARTIAL);
  assert.equal(res.action, SETUP_ACTION.APPLY_MISSING);
  const codes = res.missing.map((m) => m.code);
  assert.deepEqual(codes, ["service-not-disabled", "manager-config", "accelerator-config", "editor-prefs", "wrapper"]);
});

test("分岐 4 (not-installed): 未導入かつ競合なしなら全体導入フローへ分類する", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: false, path: BASE_CONFIG.binaryPath },
    service: { supported: true, serviceName: "Unity Accelerator", installed: false, running: false, startType: null },
    server: { status: "stopped" },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });

  assert.equal(res.state, SETUP_STATE.NOT_INSTALLED);
  assert.equal(res.action, SETUP_ACTION.INSTALL_ALL);
  assert.ok(res.missing.some((m) => m.code === "binary"));
  assert.ok(res.missing.some((m) => m.code === "editor-prefs"));
  assert.ok(res.missing.some((m) => m.code === "wrapper"));
});

test("Windows サービスはサービス名 UnityAccelerator を見て、無ければ旧名 \"Unity Accelerator\" も見る", async () => {
  const { inspectWindowsService } = await import("../skills/setup-unity/accelerator/lib/installer.mjs");
  const queried = [];
  const svc = (registered) => (args) => {
    queried.push(args[1]);
    if (args[1] !== registered) return { ok: false, stdout: "" };
    if (args[0] === "query") return { ok: true, stdout: "STATE              : 1  STOPPED" };
    return { ok: true, stdout: "START_TYPE         : 4   DISABLED" };
  };
  const env = {};
  const current = inspectWindowsService({ platform: "win32", env, queryFn: svc("UnityAccelerator") });
  assert.equal(current.serviceName, "UnityAccelerator");
  assert.equal(current.installed, true);
  assert.equal(current.startType, "DISABLED");

  const legacy = inspectWindowsService({ platform: "win32", env, queryFn: svc("Unity Accelerator") });
  assert.equal(legacy.serviceName, "Unity Accelerator");
  assert.equal(legacy.installed, true);

  const none = inspectWindowsService({ platform: "win32", env, queryFn: svc("other") });
  assert.equal(none.installed, false);
  assert.equal(none.serviceName, "UnityAccelerator");
});
