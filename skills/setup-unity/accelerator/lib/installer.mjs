// Unity Accelerator の導入状態確認（読み取り専用）と、非サービス導入計画の生成。
//
// 方針:
//   - Windows 公式インストーラは既定で Windows サービス "Unity Accelerator" を登録・常駐起動する。
//   - 本プロジェクトでは常駐させないオンデマンド運用のため、導入後にサービスを停止＋無効化（Disabled）し、
//     以後は本ツールの `acquire` / `start` が `unity-accelerator.exe run --persist <dir>` を直接起動する。
//
// 依存なし（Node 標準のみ）。

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { OFFICIAL_INSTALLER } from "./constants.mjs";
/* global process */

/**
 * PATH または指定パスから unity-accelerator バイナリの存在を読み取り専用で確認する。
 * テスト用に環境変数 UNITY_ACCELERATOR_MOCK_BINARY（"missing" またはパス文字列）で差し替え可能。
 */
export function detectInstalledBinary(
  configuredPath,
  { platform = process.platform, env = process.env, whichFn = null } = {}
) {
  if (env.UNITY_ACCELERATOR_MOCK_BINARY !== undefined) {
    const raw = env.UNITY_ACCELERATOR_MOCK_BINARY.trim();
    if (!raw || raw.toLowerCase() === "missing") {
      return { found: false, path: configuredPath || OFFICIAL_INSTALLER.defaultWindowsBinary, source: "mock-missing" };
    }
    return { found: true, path: raw, source: "mock-found" };
  }
  const candidates = [];
  if (configuredPath) candidates.push(configuredPath);
  if (platform === "win32" && configuredPath !== OFFICIAL_INSTALLER.defaultWindowsBinary) {
    candidates.push(OFFICIAL_INSTALLER.defaultWindowsBinary);
  }
  for (const p of candidates) {
    if (/[\\/]/.test(p) && existsSync(p)) {
      return { found: true, path: p, source: p === configuredPath ? "configured" : "default-path" };
    }
  }
  const probe =
    whichFn ||
    ((cmd) => {
      try {
        const tool = platform === "win32" ? "where.exe" : "which";
        const out = execFileSync(tool, [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        const first = out
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean);
        return first || null;
      } catch {
        return null;
      }
    });
  const foundInPath = probe(platform === "win32" ? "unity-accelerator.exe" : "unity-accelerator");
  if (foundInPath) {
    return { found: true, path: foundInPath, source: "PATH" };
  }
  return { found: false, path: configuredPath || OFFICIAL_INSTALLER.defaultWindowsBinary, source: "missing" };
}

/**
 * Windows サービス "Unity Accelerator" の登録・起動状態を読み取り専用で確認する。
 * テスト用に環境変数 UNITY_ACCELERATOR_MOCK_SERVICE（none / disabled / running / auto-stopped / demand-stopped）で差し替え可能。
 */
export function inspectWindowsService({
  platform = process.platform,
  env = process.env,
  serviceName = OFFICIAL_INSTALLER.windowsServiceName,
  queryFn = null,
} = {}) {
  if (env.UNITY_ACCELERATOR_MOCK_SERVICE !== undefined) {
    const mode = env.UNITY_ACCELERATOR_MOCK_SERVICE.trim().toLowerCase();
    if (mode === "none" || mode === "") {
      return { supported: true, serviceName, installed: false, running: false, startType: null };
    }
    if (mode === "disabled") {
      return { supported: true, serviceName, installed: true, running: false, startType: "DISABLED" };
    }
    if (mode === "running") {
      return { supported: true, serviceName, installed: true, running: true, startType: "AUTO_START" };
    }
    if (mode === "auto-stopped") {
      return { supported: true, serviceName, installed: true, running: false, startType: "AUTO_START" };
    }
    if (mode === "demand-stopped") {
      return { supported: true, serviceName, installed: true, running: false, startType: "DEMAND_START" };
    }
  }
  if (platform !== "win32") {
    return { supported: false, installed: false, running: false, startType: null };
  }
  const run =
    queryFn ||
    ((args) => {
      try {
        return {
          ok: true,
          stdout: execFileSync("sc.exe", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
        };
      } catch (err) {
        return { ok: false, stdout: String(err?.stdout || ""), stderr: String(err?.stderr || "") };
      }
    });

  const q = run(["query", serviceName]);
  if (!q.ok) {
    return { supported: true, serviceName, installed: false, running: false, startType: null };
  }
  const running = /STATE\s*:\s*\d+\s+RUNNING/i.test(q.stdout);
  const qc = run(["qc", serviceName]);
  const startMatch = qc.ok ? qc.stdout.match(/START_TYPE\s*:\s*\d+\s+(\S+)/i) : null;
  return {
    supported: true,
    serviceName,
    installed: true,
    running,
    startType: startMatch ? startMatch[1] : null,
  };
}

/**
 * 非サービス導入の具体手順（コマンド一覧）を生成する（この関数はホストを変更しない）。
 */
export function buildInstallPlan(config, opts = {}) {
  const platform = opts.platform || process.platform;
  const installDir = opts.installDir || OFFICIAL_INSTALLER.defaultWindowsInstallDir;
  const binary = detectInstalledBinary(config.binaryPath, { platform, whichFn: opts.whichFn });
  const service = inspectWindowsService({ platform, queryFn: opts.serviceQueryFn });

  const installerFileName = `unity-accelerator-${OFFICIAL_INSTALLER.version}-windows-x64-installer.exe`;
  const steps = [
    {
      step: 1,
      title: "公式 Windows インストーラを取得",
      command: `Invoke-WebRequest -Uri "${OFFICIAL_INSTALLER.windowsUrl}" -OutFile "$env:TEMP\\${installerFileName}"`,
    },
    {
      step: 2,
      title: "管理者権限で unattended インストール（TLS 無効・ローカル用ディレクトリ指定）",
      command:
        `& "$env:TEMP\\${installerFileName}" --mode unattended --tls-config none ` +
        `--install-dir "${installDir}" --storage-dir "${config.persistDir}" ` +
        `--admin-username admin --admin-password "<STRONG_LOCAL_PASSWORD>"`,
      note: "公式インストーラは Windows サービスを自動登録して開始するため、直後の Step 3 で必ず停止＋無効化する。",
    },
    {
      step: 3,
      title: "常駐 Windows サービスを停止・無効化（オンデマンド専用にする）",
      command: `sc.exe stop "${OFFICIAL_INSTALLER.windowsServiceName}"; sc.exe config "${OFFICIAL_INSTALLER.windowsServiceName}" start= disabled`,
    },
    {
      step: 4,
      title: "導入済みバイナリと CLI 設定キーを実機確認",
      command: `& "${installDir}\\unity-accelerator.exe" --version; & "${installDir}\\unity-accelerator.exe" config help`,
    },
    {
      step: 5,
      title: "マネージャ設定・unity-accelerator.cfg・Unity グローバル設定を適用",
      command:
        `node "<plugin>/skills/setup-unity/accelerator/cli.mjs" config set --binary "${installDir}\\unity-accelerator.exe" --max-gb 50 && ` +
        `node "<plugin>/skills/setup-unity/accelerator/cli.mjs" editor-prefs apply --endpoint "${config.host}:${config.port}"`,
    },
  ];

  return {
    platform,
    installerVersion: OFFICIAL_INSTALLER.version,
    releaseDate: OFFICIAL_INSTALLER.releaseDate,
    downloadUrl: OFFICIAL_INSTALLER.windowsUrl,
    binary,
    service,
    installDir,
    persistDir: config.persistDir,
    cacheDir: config.cacheDir,
    steps,
  };
}
