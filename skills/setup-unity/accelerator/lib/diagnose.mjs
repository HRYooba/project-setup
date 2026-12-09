// PC 単位の Unity Accelerator 導入・設定状態を 4 分岐で診断するモジュール。
//
// 常駐は公式 Windows サービス "UnityAccelerator"（自動起動・稼働中）に任せる前提。
//   1. configured        — バイナリあり + サービスが AUTO_START かつ RUNNING + cfg が期待エンドポイントと一致
//                          + 期待エンドポイントで待ち受け中 + Unity グローバル設定と取り込み結果キャッシュの環境変数が一致
//                          → スキップして 1 行報告
//   2. external-conflict — 管理外の既存環境あり（別エンドポイントの共有 Cache Server が Enabled、
//                          公式サービスが管理先と別の --persist で運用中、
//                          またはサービス以外のプロセスが期待ポートを占有）→ 上書きせず警告（--force 時のみ上書き許可）
//                          公式サービスが動いているのは正常状態で、競合ではない
//   3. partial           — 競合は無いが一部だけ導入/設定済み → 不足分だけを冪等に適用
//   4. not-installed     — 未導入 → 公式インストーラ導入 + 設定生成 + Unity グローバル設定適用
//
// 依存なし（Node 標準のみ）。

import { win32 } from "node:path";
import { formatBytes } from "./config.mjs";
import { serviceAutoStartCommand, serviceRestartCommand } from "./installer.mjs";

export const SETUP_STATE = Object.freeze({
  CONFIGURED: "configured",
  EXTERNAL_CONFLICT: "external-conflict",
  PARTIAL: "partial",
  NOT_INSTALLED: "not-installed",
});

export const SETUP_ACTION = Object.freeze({
  SKIP_CONFIGURED: "skip-configured",
  SKIP_EXTERNAL_CONFLICT: "skip-external-conflict",
  APPLY_MISSING: "apply-missing",
  INSTALL_ALL: "install-all",
});

/** Windows サービスの StartType が自動起動系かを判定する（AUTO_START / AUTO_START (DELAYED)）。 */
export function isAutoStartService(startType) {
  return /^AUTO_START/i.test(String(startType ?? "").trim());
}

// サービスの --persist は常に Windows パスなので、実行ホストに依らず Windows の規則で比べる。
function sameWindowsPath(a, b) {
  if (!a || !b) return false;
  return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
}

/**
 * 公式サービスが管理先と別の --persist（＝別運用の cfg とキャッシュ）を読んでいるか。
 * 読めない（null）・未登録のときは判定しない。
 */
export function isForeignServicePersist(service, config) {
  if (!service?.supported || !service.installed || !service.persistDir) return false;
  return !sameWindowsPath(service.persistDir, config.persistDir);
}

/**
 * PC ローカル Unity Accelerator の状態を 4 分岐へ分類する純粋関数。
 */
export function diagnoseSetupState({
  config,
  managerConfigExists = false,
  acceleratorConfig = null,
  binary = null,
  service = null,
  server = null,
  editorPrefs = null,
  importResultCaching = null,
}) {
  const expectedEndpoint = `${config.host}:${config.port}`;
  const serviceSupported = Boolean(service?.supported);
  const serviceInstalled = serviceSupported && Boolean(service.installed);
  const serviceRunning = serviceInstalled && Boolean(service.running);

  // 1. 管理外の既存環境（最優先: 既存運用を壊さない）
  const conflicts = [];
  if (editorPrefs?.supported && editorPrefs.enabled && editorPrefs.endpoint && editorPrefs.endpoint !== expectedEndpoint) {
    conflicts.push({
      code: "external-editor-prefs",
      detail: `Unity グローバル Cache Server に管理外エンドポイント（${editorPrefs.endpoint}）が有効化されています。`,
    });
  }
  // 別 persist のサービスは共有・別運用の可能性がある。その cfg を 127.0.0.1 で書き換えない。
  if (isForeignServicePersist(service, config)) {
    conflicts.push({
      code: "external-service-persist",
      detail:
        `Windows サービス "${service.serviceName}" は管理先と別の --persist（${service.persistDir}）で運用されています` +
        `（管理先: ${config.persistDir}）。`,
    });
  }
  if (serviceSupported && server?.running && !serviceRunning) {
    conflicts.push({
      code: "external-listener",
      detail: `${expectedEndpoint} はサービス "${service.serviceName}" 以外のプロセスが待ち受けています。`,
    });
  }

  // 2. 各構成要素の充足
  const binaryInstalled = Boolean(binary?.found);
  const serviceAutoRunning = !serviceSupported || (serviceRunning && isAutoStartService(service.startType));
  const servicePersistMatches = !isForeignServicePersist(service, config);
  const managerConfigured = Boolean(managerConfigExists);
  const acceleratorCfgSynced =
    Boolean(acceleratorConfig) &&
    acceleratorConfig.IP === config.host &&
    Number(acceleratorConfig.ProtobufPort) === config.port &&
    Number(acceleratorConfig.HTTPPort) === config.httpPort;
  // サービスが動いているのに期待ポートが開いていなければ、cfg の変更が未反映（再起動待ち）。
  const serverListening = !serviceRunning || Boolean(server?.running);
  const editorPrefsApplied =
    !editorPrefs?.supported || (Boolean(editorPrefs.enabled) && editorPrefs.endpoint === expectedEndpoint);
  const importResultCachingEnabled = !importResultCaching?.supported || Boolean(importResultCaching.enabled);

  const checks = {
    binaryInstalled,
    serviceAutoRunning,
    servicePersistMatches,
    managerConfigured,
    acceleratorCfgSynced,
    serverListening,
    editorPrefsApplied,
    importResultCachingEnabled,
  };

  const missing = [];
  if (!binaryInstalled) {
    missing.push({ code: "binary", detail: `Unity Accelerator バイナリ未導入（期待先: ${config.binaryPath}）` });
  }
  if (binaryInstalled && !serviceInstalled && serviceSupported) {
    missing.push({
      code: "service",
      detail: `Windows サービス "${service.serviceName}" が未登録です（install plan の公式インストーラで登録）`,
    });
  } else if (serviceInstalled && !serviceAutoRunning) {
    missing.push({
      code: "service-not-running",
      detail:
        `Windows サービス "${service.serviceName}" が自動起動・稼働中ではありません` +
        `（running=${service.running}, startType=${service.startType ?? "unknown"}。管理者で ${serviceAutoStartCommand(service.serviceName)}）`,
    });
  }
  if (!managerConfigured) {
    missing.push({ code: "manager-config", detail: "マネージャ設定（manager.json）が未作成です" });
  }
  if (!acceleratorCfgSynced) {
    missing.push({
      code: "accelerator-config",
      detail: `unity-accelerator.cfg が未作成または ${expectedEndpoint} / HTTP ${config.httpPort} と不一致です`,
    });
  }
  if (!serverListening) {
    missing.push({
      code: "server-not-listening",
      detail: `サービスは稼働中ですが ${expectedEndpoint} が応答しません（cfg の変更が未反映なら管理者で ${serviceRestartCommand(service.serviceName)}）`,
    });
  }
  if (!editorPrefsApplied) {
    missing.push({
      code: "editor-prefs",
      detail: `Unity グローバル Cache Server 設定（${expectedEndpoint}）が未反映です`,
    });
  }
  if (!importResultCachingEnabled) {
    missing.push({
      code: "import-result-caching",
      detail:
        `ユーザー環境変数 ${importResultCaching.name}=1 が未設定です（現在: ${importResultCaching.value ?? "(未設定)"}。` +
        "FBX などの取り込み結果が共有されない。editor-prefs apply で設定）",
    });
  }

  const base = { expectedEndpoint, conflicts, missing, checks };

  if (conflicts.length > 0) {
    return {
      state: SETUP_STATE.EXTERNAL_CONFLICT,
      action: SETUP_ACTION.SKIP_EXTERNAL_CONFLICT,
      summary: `管理外の既存環境を検出したため上書きせずスキップします（${conflicts.map((c) => c.code).join(", ")}。強制変更は --force）`,
      ...base,
    };
  }

  if (missing.length === 0) {
    return {
      state: SETUP_STATE.CONFIGURED,
      action: SETUP_ACTION.SKIP_CONFIGURED,
      summary: `導入・設定済み（${expectedEndpoint} / Windows サービス常駐 / 上限 ${formatBytes(config.maxCacheBytes)}）— スキップ`,
      ...base,
    };
  }

  const hasAnyPiece =
    binaryInstalled ||
    managerConfigured ||
    Boolean(acceleratorConfig) ||
    serviceInstalled ||
    Boolean(editorPrefs?.supported && editorPrefs.enabled && editorPrefs.endpoint === expectedEndpoint);

  if (hasAnyPiece) {
    return {
      state: SETUP_STATE.PARTIAL,
      action: SETUP_ACTION.APPLY_MISSING,
      summary: `一部未設定（不足: ${missing.map((m) => m.code).join(", ")}）— 不足分のみ冪等に適用します`,
      ...base,
    };
  }

  return {
    state: SETUP_STATE.NOT_INSTALLED,
    action: SETUP_ACTION.INSTALL_ALL,
    summary: `未導入 — 公式インストーラ導入・設定生成（${expectedEndpoint} / ${formatBytes(config.maxCacheBytes)}）・Unity グローバル設定を実行します`,
    ...base,
  };
}
