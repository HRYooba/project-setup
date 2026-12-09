// Unity Accelerator の導入状態確認（読み取り専用）と、導入計画の生成。
//
// 常駐は公式インストーラが登録する Windows サービス "UnityAccelerator"（表示名 "Unity Accelerator"）に任せる。
// 自動起動・稼働中のまま使い、本ツールはサービスを止めたり無効化したりしない。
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
        const out = execFileSync(tool, [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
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
 * Windows サービス "UnityAccelerator"（旧名 "Unity Accelerator" も）の登録・起動状態を読み取り専用で確認する。
 * persistDir はサービスのコマンドラインの --persist（unity-accelerator.cfg を読む場所。読めなければ null）。
 * テスト用に環境変数 UNITY_ACCELERATOR_MOCK_SERVICE（none / disabled / running / auto-stopped / demand-stopped）と
 * UNITY_ACCELERATOR_MOCK_SERVICE_PERSIST で差し替え可能。
 */
export function inspectWindowsService({
  platform = process.platform,
  env = process.env,
  serviceName = null,
  queryFn = null,
} = {}) {
  const candidates = serviceName
    ? [serviceName]
    : [OFFICIAL_INSTALLER.windowsServiceName, ...OFFICIAL_INSTALLER.legacyWindowsServiceNames];
  if (env.UNITY_ACCELERATOR_MOCK_SERVICE !== undefined) {
    const name = candidates[0];
    const persistDir = env.UNITY_ACCELERATOR_MOCK_SERVICE_PERSIST || null;
    const mocks = {
      disabled: { running: false, startType: "DISABLED" },
      running: { running: true, startType: "AUTO_START" },
      "auto-stopped": { running: false, startType: "AUTO_START" },
      "demand-stopped": { running: false, startType: "DEMAND_START" },
    };
    const mock = mocks[env.UNITY_ACCELERATOR_MOCK_SERVICE.trim().toLowerCase()];
    return mock
      ? { supported: true, serviceName: name, installed: true, ...mock, persistDir }
      : { supported: true, serviceName: name, installed: false, running: false, startType: null, persistDir: null };
  }
  if (platform !== "win32") {
    return { supported: false, serviceName: candidates[0], installed: false, running: false, startType: null, persistDir: null };
  }
  const run =
    queryFn ||
    ((args) => {
      try {
        return {
          ok: true,
          stdout: execFileSync("sc.exe", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }),
        };
      } catch (err) {
        return { ok: false, stdout: String(err?.stdout || ""), stderr: String(err?.stderr || "") };
      }
    });

  for (const name of candidates) {
    const q = run(["query", name]);
    if (!q.ok) continue;
    const running = /STATE\s*:\s*\d+\s+RUNNING/i.test(q.stdout);
    const qc = run(["qc", name]);
    const startMatch = qc.ok ? qc.stdout.match(/START_TYPE\s*:\s*\d+\s+(\S+)/i) : null;
    const persistMatch = qc.ok ? qc.stdout.match(/BINARY_PATH_NAME\s*:.*?--persist\s+(?:"([^"]+)"|(\S+))/i) : null;
    return {
      supported: true,
      serviceName: name,
      installed: true,
      running,
      startType: startMatch ? startMatch[1] : null,
      persistDir: persistMatch ? persistMatch[1] || persistMatch[2] : null,
    };
  }
  return { supported: true, serviceName: candidates[0], installed: false, running: false, startType: null, persistDir: null };
}

/** サービスを自動起動・稼働中にする管理者コマンド（sc.exe はサービス名しか受け付けない）。 */
export function serviceAutoStartCommand(serviceName = OFFICIAL_INSTALLER.windowsServiceName) {
  return `sc.exe config ${serviceName} start= auto; Start-Service ${serviceName}; sc.exe qc ${serviceName}`;
}

/** unity-accelerator.cfg の変更を読ませる管理者コマンド（サービスは起動時にしか cfg を読まない）。 */
export function serviceRestartCommand(serviceName = OFFICIAL_INSTALLER.windowsServiceName) {
  return `Restart-Service ${serviceName}`;
}

/**
 * 導入の具体手順（コマンド一覧）を生成する（この関数はホストを変更しない）。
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
      title: "管理者権限で unattended インストール（TLS 無効・サービスの --persist をこのツールの persist に向ける）",
      // ダッシュボード管理者のパスワードは実行時に乱数で作り、平文をどこにも残さない。
      command:
        `$b = New-Object byte[] 18; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ` +
        `$pw = [Convert]::ToBase64String($b) -replace '[+/]','x'; ` +
        `$p = Start-Process -Wait -PassThru -FilePath "$env:TEMP\\${installerFileName}" -ArgumentList ` +
        `'--mode','unattended','--tls-config','none','--enable-cdp','false',` +
        `'--action-on-existing-install-found','reconfigure',` +
        `'--install-dir','"${installDir}"','--storage-dir','"${config.persistDir}"',` +
        `'--admin-username','local','--admin-password',$pw; $pw = $null; $p.ExitCode`,
      note:
        "管理者 PowerShell で実行する（インストーラのマニフェストが requireAdministrator）。" +
        "unattended では --admin-username / --admin-password が必須（無いと exit 1。理由は %TEMP%\\installbuilder_installer.log に出る）。" +
        "インストーラは GUI 実行形式で & では完了を待たないため Start-Process -Wait で呼ぶ。" +
        `インストーラが登録するサービス "${OFFICIAL_INSTALLER.windowsServiceName}" は止めず、自動起動・稼働中のまま使う。`,
    },
    {
      step: 3,
      title: "Windows サービスを自動起動・稼働中にする（無効化されていた PC 向け。既に AUTO_START / RUNNING なら不要）",
      command: serviceAutoStartCommand(),
    },
    {
      step: 4,
      title: "unity-accelerator.cfg（127.0.0.1:10080 / HTTP 18080 / 上限 50 GiB）と Unity グローバル設定を適用",
      command:
        `node "<plugin>/skills/setup-unity/accelerator/cli.mjs" config set --binary "${installDir}\\unity-accelerator.exe" --max-gb 50 --evict-gb 40; ` +
        `node "<plugin>/skills/setup-unity/accelerator/cli.mjs" editor-prefs apply --endpoint "${config.host}:${config.port}"`,
    },
    {
      step: 5,
      title: "cfg を読ませるためにサービスを再起動（管理者。config set が「変更あり」を返したときだけ）",
      command: serviceRestartCommand(),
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
