// PC 単位の Unity Accelerator 導入・設定状態を 4 分岐で診断するモジュール。
//
// 4 分岐の定義:
//   1. configured        — 導入・設定済み（バイナリあり + サービス無効/未登録 + 設定一致 + Unity グローバル設定一致
//                          + 取り込み結果キャッシュ上書きの環境変数 + 固定パスのラッパーが現行の CLI を指している）
//                          → スキップして 1 行報告
//   2. external-conflict — 管理外の既存環境あり（別 IP の共有サーバが Enabled、または Windows サービスが稼働中/自動起動、
//                          または管理外プロセスがポート占有）→ 上書きせず警告してスキップ（--force 時のみ上書き許可）
//   3. partial           — 一部未設定（競合は無いが一部のみ導入/設定済み）→ 不足分だけを冪等に適用
//                          （ラッパーの未配置・旧版は config set、環境変数の欠けは editor-prefs apply で補える）
//   4. not-installed     — 未導入 → 公式インストーラ導入 + サービス停止/無効化 + 設定生成 + Unity グローバル設定適用
//
// 依存なし（Node 標準のみ）。

import { formatBytes } from "./config.mjs";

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

/** Windows サービスの StartType が自動起動系かを判定する。 */
export function isAutoStartService(startType) {
  return /^AUTO_START/i.test(String(startType ?? "").trim());
}

/** Windows サービスが管理外の常駐運用中（稼働中 または 自動起動設定）かを判定する。 */
export function isExternalWindowsService(service) {
  if (!service?.supported || !service.installed) return false;
  return Boolean(service.running || isAutoStartService(service.startType));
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
  wrapper = null,
}) {
  const expectedEndpoint = `${config.host}:${config.port}`;
  const conflicts = [];

  // 1. 管理外の既存環境チェック（最優先: 既存運用を絶対に壊さない）
  if (editorPrefs?.supported && editorPrefs.enabled && editorPrefs.endpoint && editorPrefs.endpoint !== expectedEndpoint) {
    conflicts.push({
      code: "external-editor-prefs",
      detail: `Unity グローバル Cache Server に管理外エンドポイント（${editorPrefs.endpoint}）が有効化されています。`,
    });
  }

  if (isExternalWindowsService(service)) {
    conflicts.push({
      code: "external-windows-service",
      detail:
        `Windows サービス "${service.serviceName}" が別運用されています` +
        `（running=${service.running}, startType=${service.startType ?? "unknown"}）。`,
    });
  }

  if (!managerConfigExists && server?.status === "running-external") {
    conflicts.push({
      code: "external-listener",
      detail: `${expectedEndpoint} は本ツール管理外のプロセスが既にリッスンしています。`,
    });
  }

  // 2. 各構成要素の充足チェック
  const binaryInstalled = Boolean(binary?.found);
  const serviceNonResident =
    !service?.supported ||
    !service.installed ||
    (!service.running && /^DISABLED$/i.test(String(service.startType ?? "").trim()));
  const managerConfigured = Boolean(managerConfigExists);
  const acceleratorCfgSynced =
    Boolean(acceleratorConfig) &&
    acceleratorConfig.IP === config.host &&
    Number(acceleratorConfig.ProtobufPort) === config.port;
  const editorPrefsApplied =
    !editorPrefs?.supported || (Boolean(editorPrefs.enabled) && editorPrefs.endpoint === expectedEndpoint);

  const importResultCachingEnabled = !importResultCaching?.supported || Boolean(importResultCaching.enabled);
  const wrapperCurrent = Boolean(wrapper?.installed && wrapper.current);

  const checks = {
    binaryInstalled,
    serviceNonResident,
    managerConfigured,
    acceleratorCfgSynced,
    editorPrefsApplied,
    importResultCachingEnabled,
    wrapperCurrent,
  };

  const missing = [];
  if (!binaryInstalled) {
    missing.push({ code: "binary", detail: `Unity Accelerator バイナリ未導入（期待先: ${config.binaryPath}）` });
  }
  if (!serviceNonResident) {
    missing.push({
      code: "service-not-disabled",
      detail: `Windows サービス "${service?.serviceName}" が Disabled ではありません（startType=${service?.startType ?? "unknown"}）`,
    });
  }
  if (!managerConfigured) {
    missing.push({ code: "manager-config", detail: "マネージャ設定（manager.json）が未作成です" });
  }
  if (!acceleratorCfgSynced) {
    missing.push({
      code: "accelerator-config",
      detail: `unity-accelerator.cfg が未作成または ${expectedEndpoint} と不一致です`,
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

  if (!wrapperCurrent) {
    missing.push({
      code: "wrapper",
      detail: wrapper?.installed
        ? `固定パスのラッパー（${wrapper.cmdPath}）が指す CLI が現行版と異なります（config set で更新）`
        : `固定パスのラッパー（${wrapper?.cmdPath ?? "<home>/bin/unity-accel.cmd"}）が未配置です（config set で配置）`,
    });
  }

  if (conflicts.length > 0) {
    return {
      state: SETUP_STATE.EXTERNAL_CONFLICT,
      action: SETUP_ACTION.SKIP_EXTERNAL_CONFLICT,
      expectedEndpoint,
      summary: `管理外の既存環境を検出したため上書きせずスキップします（${conflicts.map((c) => c.code).join(", ")}。強制変更は --force）`,
      conflicts,
      missing,
      checks,
    };
  }

  if (missing.length === 0) {
    return {
      state: SETUP_STATE.CONFIGURED,
      action: SETUP_ACTION.SKIP_CONFIGURED,
      expectedEndpoint,
      summary: `導入・設定済み（${expectedEndpoint} / 非サービス / 上限 ${formatBytes(config.maxCacheBytes)}）— スキップ`,
      conflicts,
      missing,
      checks,
    };
  }

  const hasAnyPiece =
    binaryInstalled ||
    managerConfigured ||
    Boolean(wrapper?.installed) ||
    Boolean(acceleratorConfig) ||
    Boolean(service?.supported && service.installed) ||
    Boolean(editorPrefs?.supported && editorPrefs.enabled && editorPrefs.endpoint === expectedEndpoint);

  if (hasAnyPiece) {
    return {
      state: SETUP_STATE.PARTIAL,
      action: SETUP_ACTION.APPLY_MISSING,
      expectedEndpoint,
      summary: `一部未設定（不足: ${missing.map((m) => m.code).join(", ")}）— 不足分のみ冪等に適用します`,
      conflicts,
      missing,
      checks,
    };
  }

  return {
    state: SETUP_STATE.NOT_INSTALLED,
    action: SETUP_ACTION.INSTALL_ALL,
    expectedEndpoint,
    summary: `未導入 — 公式インストーラ導入・サービス無効化・設定生成（${expectedEndpoint} / ${formatBytes(config.maxCacheBytes)}）・Unity グローバル設定を実行します`,
    conflicts,
    missing,
    checks,
  };
}
