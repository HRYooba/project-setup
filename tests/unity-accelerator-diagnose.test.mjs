// unity-accelerator: PC 側セットアップ 4 分岐診断（configured / external-conflict / partial / not-installed）のユニットテスト。
// 常駐は公式 Windows サービス "UnityAccelerator"（AUTO_START / RUNNING）が正常状態。

import assert from "node:assert/strict";
import { test } from "node:test";
import { GIB } from "../skills/setup-unity/accelerator/lib/constants.mjs";
import {
  SETUP_ACTION,
  SETUP_STATE,
  diagnoseSetupState,
  isForeignServicePersist,
} from "../skills/setup-unity/accelerator/lib/diagnose.mjs";

const PERSIST = "C:\\ua\\persist";

const BASE_CONFIG = {
  host: "127.0.0.1",
  port: 10080,
  httpPort: 18080,
  maxCacheBytes: 50 * GIB,
  evictUntilBytes: 40 * GIB,
  persistDir: PERSIST,
  binaryPath: "C:\\Program Files\\Unity\\accelerator\\unity-accelerator.exe",
};

const IMPORT_CACHING_NAME = "UNITY_CACHE_SERVER_IMPORT_RESULT_CACHING_ENABLED";
const IMPORT_CACHING_ON = { supported: true, name: IMPORT_CACHING_NAME, value: "1", enabled: true };

const SERVICE_RUNNING = {
  supported: true,
  serviceName: "UnityAccelerator",
  installed: true,
  running: true,
  startType: "AUTO_START",
  persistDir: PERSIST,
};
const SERVICE_ABSENT = { supported: true, serviceName: "UnityAccelerator", installed: false, running: false, startType: null, persistDir: null };

const CONFIGURED_INPUT = {
  config: BASE_CONFIG,
  managerConfigExists: true,
  acceleratorConfig: { IP: "127.0.0.1", ProtobufPort: 10080, HTTPPort: 18080 },
  binary: { found: true, path: BASE_CONFIG.binaryPath },
  service: SERVICE_RUNNING,
  server: { running: true },
  editorPrefs: { supported: true, enabled: true, endpoint: "127.0.0.1:10080" },
  importResultCaching: IMPORT_CACHING_ON,
};

const codes = (res) => res.missing.map((m) => m.code);

test("分岐 1 (configured): バイナリあり・サービス AUTO_START/RUNNING・cfg 一致・待ち受け・グローバル設定一致ならスキップ", () => {
  const res = diagnoseSetupState(CONFIGURED_INPUT);

  assert.equal(res.state, SETUP_STATE.CONFIGURED);
  assert.equal(res.action, SETUP_ACTION.SKIP_CONFIGURED);
  assert.deepEqual(res.conflicts, []);
  assert.deepEqual(res.missing, []);
});

test("分岐 1 (configured): 遅延自動起動も自動起動として扱い、サービスの persist が読めなければ判定しない", () => {
  for (const service of [
    { ...SERVICE_RUNNING, startType: "AUTO_START  (DELAYED)" },
    { ...SERVICE_RUNNING, persistDir: null },
    { ...SERVICE_RUNNING, persistDir: "c:/ua/persist/" },
  ]) {
    const res = diagnoseSetupState({ ...CONFIGURED_INPUT, service });
    assert.equal(res.state, SETUP_STATE.CONFIGURED, JSON.stringify(service));
  }
});

test("公式サービスが稼働中なのは正常状態で、競合に数えない", () => {
  const res = diagnoseSetupState(CONFIGURED_INPUT);
  assert.ok(!res.conflicts.some((c) => c.code === "external-listener"));
  assert.ok(!res.conflicts.some((c) => c.code === "external-windows-service"));
});

test("分岐 3 (partial): サービスが無効化・手動起動・停止中なら service-not-running を挙げる", () => {
  for (const patch of [
    { running: false, startType: "DISABLED" },
    { running: false, startType: "DEMAND_START" },
    { running: false, startType: "AUTO_START" },
    { running: true, startType: "DEMAND_START" },
  ]) {
    const service = { ...SERVICE_RUNNING, ...patch };
    const res = diagnoseSetupState({ ...CONFIGURED_INPUT, service, server: { running: service.running } });
    assert.equal(res.state, SETUP_STATE.PARTIAL, JSON.stringify(patch));
    assert.deepEqual(codes(res), ["service-not-running"], JSON.stringify(patch));
    assert.match(res.missing[0].detail, /start= auto/);
    assert.equal(res.checks.serviceAutoRunning, false);
  }
});

test("分岐 3 (partial): サービスが稼働中なのに期待ポートが応答しなければ再起動を促す", () => {
  const res = diagnoseSetupState({ ...CONFIGURED_INPUT, server: { running: false } });
  assert.equal(res.state, SETUP_STATE.PARTIAL);
  assert.deepEqual(codes(res), ["server-not-listening"]);
  assert.match(res.missing[0].detail, /Restart-Service UnityAccelerator/);
});

test("分岐 2c (external-conflict): 公式サービスが管理先と別の --persist で運用中なら上書きせず保護する", () => {
  for (const service of [
    { ...SERVICE_RUNNING, persistDir: "D:\\shared\\persist" },
    { ...SERVICE_RUNNING, running: false, startType: "AUTO_START", persistDir: "D:\\shared\\persist" },
  ]) {
    const res = diagnoseSetupState({ ...CONFIGURED_INPUT, service, server: { running: service.running } });
    assert.equal(res.state, SETUP_STATE.EXTERNAL_CONFLICT, JSON.stringify(service));
    assert.equal(res.action, SETUP_ACTION.SKIP_EXTERNAL_CONFLICT);
    assert.deepEqual(
      res.conflicts.map((c) => c.code),
      ["external-service-persist"]
    );
    assert.equal(res.checks.servicePersistMatches, false);
  }
});

test("isForeignServicePersist: 未登録・persist 不明・同じパス（表記揺れ含む）は別運用とみなさない", () => {
  assert.equal(isForeignServicePersist(SERVICE_ABSENT, BASE_CONFIG), false);
  assert.equal(isForeignServicePersist({ ...SERVICE_RUNNING, persistDir: null }, BASE_CONFIG), false);
  assert.equal(isForeignServicePersist({ ...SERVICE_RUNNING, persistDir: "c:/UA/persist/" }, BASE_CONFIG), false);
  assert.equal(isForeignServicePersist({ ...SERVICE_RUNNING, persistDir: "D:\\shared\\persist" }, BASE_CONFIG), true);
  assert.equal(isForeignServicePersist({ supported: false }, BASE_CONFIG), false);
});

test("分岐 3 (partial): cfg が HTTP ポートまで一致しなければ accelerator-config を挙げる", () => {
  for (const acceleratorConfig of [null, { IP: "127.0.0.1", ProtobufPort: 10080 }, { IP: "0.0.0.0", ProtobufPort: 10080, HTTPPort: 18080 }]) {
    const res = diagnoseSetupState({ ...CONFIGURED_INPUT, acceleratorConfig });
    assert.equal(res.state, SETUP_STATE.PARTIAL, JSON.stringify(acceleratorConfig));
    assert.deepEqual(codes(res), ["accelerator-config"]);
  }
});

test("分岐 3 (partial): 取り込み結果キャッシュ上書きの環境変数が 1 でなければ import-result-caching だけを不足に挙げる", () => {
  for (const value of [null, "0", "true"]) {
    const res = diagnoseSetupState({
      ...CONFIGURED_INPUT,
      importResultCaching: { supported: true, name: IMPORT_CACHING_NAME, value, enabled: false },
    });
    assert.equal(res.state, SETUP_STATE.PARTIAL, `value=${value}`);
    assert.deepEqual(codes(res), ["import-result-caching"]);
    assert.equal(res.checks.importResultCachingEnabled, false);
  }
  // 自動設定できない OS では不足に数えない
  const unsupported = diagnoseSetupState({ ...CONFIGURED_INPUT, importResultCaching: { supported: false } });
  assert.equal(unsupported.state, SETUP_STATE.CONFIGURED);
});

test("分岐 3 (partial): グローバル設定が無効・未設定なら editor-prefs を挙げる", () => {
  const res = diagnoseSetupState({ ...CONFIGURED_INPUT, editorPrefs: { supported: true, enabled: false, endpoint: null } });
  assert.equal(res.state, SETUP_STATE.PARTIAL);
  assert.deepEqual(codes(res), ["editor-prefs"]);
});

test("分岐 2a (external-conflict): 別 IP の共有 Cache Server が Enabled なら上書きせず警告スキップ", () => {
  const res = diagnoseSetupState({
    ...CONFIGURED_INPUT,
    editorPrefs: { supported: true, enabled: true, endpoint: "10.0.0.25:10080" },
  });

  assert.equal(res.state, SETUP_STATE.EXTERNAL_CONFLICT);
  assert.equal(res.action, SETUP_ACTION.SKIP_EXTERNAL_CONFLICT);
  assert.deepEqual(
    res.conflicts.map((c) => c.code),
    ["external-editor-prefs"]
  );
});

test("分岐 2a: 別 IP でも Disabled なら競合ではない（partial で editor-prefs を適用する）", () => {
  const res = diagnoseSetupState({
    ...CONFIGURED_INPUT,
    editorPrefs: { supported: true, enabled: false, endpoint: "10.0.0.25:10080" },
  });
  assert.equal(res.state, SETUP_STATE.PARTIAL);
  assert.deepEqual(codes(res), ["editor-prefs"]);
});

test("分岐 2b (external-conflict): サービスが動いていないのに期待ポートが占有されていれば競合", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: true, path: BASE_CONFIG.binaryPath },
    service: SERVICE_ABSENT,
    server: { running: true },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });

  assert.equal(res.state, SETUP_STATE.EXTERNAL_CONFLICT);
  assert.deepEqual(
    res.conflicts.map((c) => c.code),
    ["external-listener"]
  );
});

test("分岐 3 (partial): 競合なしでバイナリのみ導入済みなら不足分を順に挙げる", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: true, path: BASE_CONFIG.binaryPath },
    service: { ...SERVICE_RUNNING, running: false, startType: "DISABLED" },
    server: { running: false },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });

  assert.equal(res.state, SETUP_STATE.PARTIAL);
  assert.equal(res.action, SETUP_ACTION.APPLY_MISSING);
  assert.deepEqual(codes(res), ["service-not-running", "manager-config", "accelerator-config", "editor-prefs"]);
});

test("分岐 3 (partial): バイナリがあってサービスが未登録なら service を挙げる", () => {
  const res = diagnoseSetupState({ ...CONFIGURED_INPUT, service: SERVICE_ABSENT, server: { running: false } });
  assert.equal(res.state, SETUP_STATE.PARTIAL);
  assert.deepEqual(codes(res), ["service"]);
});

test("分岐 4 (not-installed): 未導入かつ競合なしなら全体導入フローへ分類する", () => {
  const res = diagnoseSetupState({
    config: BASE_CONFIG,
    managerConfigExists: false,
    acceleratorConfig: null,
    binary: { found: false, path: BASE_CONFIG.binaryPath },
    service: SERVICE_ABSENT,
    server: { running: false },
    editorPrefs: { supported: true, enabled: false, endpoint: null },
  });

  assert.equal(res.state, SETUP_STATE.NOT_INSTALLED);
  assert.equal(res.action, SETUP_ACTION.INSTALL_ALL);
  assert.ok(res.missing.some((m) => m.code === "binary"));
  assert.ok(res.missing.some((m) => m.code === "editor-prefs"));
  assert.ok(
    !res.missing.some((m) => m.code === "service" || m.code === "service-not-running"),
    "バイナリが無い間はサービス未登録を別に数えない"
  );
});

test("サービス API の無い OS ではサービスを判定に使わない", () => {
  const res = diagnoseSetupState({
    ...CONFIGURED_INPUT,
    service: { supported: false, serviceName: "UnityAccelerator", installed: false, running: false, startType: null },
  });
  assert.equal(res.state, SETUP_STATE.CONFIGURED);
});

test("Windows サービスはサービス名 UnityAccelerator を見て、無ければ旧名 \"Unity Accelerator\" も見る", async () => {
  const { inspectWindowsService } = await import("../skills/setup-unity/accelerator/lib/installer.mjs");
  const svc = (registered) => (args) => {
    if (args[1] !== registered) return { ok: false, stdout: "" };
    if (args[0] === "query") return { ok: true, stdout: "STATE              : 4  RUNNING" };
    return {
      ok: true,
      stdout: [
        "START_TYPE         : 2   AUTO_START",
        '        BINARY_PATH_NAME   : "C:\\Program Files\\Unity\\accelerator\\unity-accelerator.exe" run --persist "C:\\ua\\persist"',
      ].join("\r\n"),
    };
  };
  const env = {};
  const current = inspectWindowsService({ platform: "win32", env, queryFn: svc("UnityAccelerator") });
  assert.equal(current.serviceName, "UnityAccelerator");
  assert.equal(current.installed, true);
  assert.equal(current.running, true);
  assert.equal(current.startType, "AUTO_START");
  assert.equal(current.persistDir, PERSIST);

  const legacy = inspectWindowsService({ platform: "win32", env, queryFn: svc("Unity Accelerator") });
  assert.equal(legacy.serviceName, "Unity Accelerator");
  assert.equal(legacy.installed, true);

  const none = inspectWindowsService({ platform: "win32", env, queryFn: svc("other") });
  assert.equal(none.installed, false);
  assert.equal(none.serviceName, "UnityAccelerator");
});
