// Unity の「取り込み結果キャッシュ」上書きをユーザー環境変数で入れる・外す・読む。
//
// プロジェクト設定 m_CacheServerImportResultCachingEnabled: 0 のままだと、Accelerator へ載るのは
// テクスチャとシェーダのキャッシュだけで、FBX などの取り込み結果は共有されない。
// Unity 6000.6 は環境変数 UNITY_CACHE_SERVER_IMPORT_RESULT_CACHING_ENABLED=1 でこれを上書きするため、
// リポジトリを変えずに GUI 起動（unity open）を含む全 Editor へ効かせられる。
//
// 書き込みはユーザースコープ（HKCU\Environment）だけ。[Environment]::SetEnvironmentVariable(..., 'User') は
// WM_SETTINGCHANGE を送るので、以後に Explorer から起動したプロセスへ届く。起動済みのシェル・Unity Hub・エージェントは
// 古い環境を子へ引き継ぐため、それらから起こす Editor へは再起動するまで届かない。
// テストやドライランではバックエンドを差し替え、ライブのホスト環境へ触れない。
// 依存なし（Node 標準のみ）。

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
/* global process */

export const IMPORT_RESULT_CACHING_ENV = "UNITY_CACHE_SERVER_IMPORT_RESULT_CACHING_ENABLED";
export const IMPORT_RESULT_CACHING_VALUE = "1";

/** メモリ上のモックバックエンド（ユニットテスト用）。 */
export function createMemoryUserEnvBackend(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    kind: "memory",
    location: "memory",
    read: (name) => (store.has(name) ? store.get(name) : null),
    write: (name, value) => void store.set(name, String(value)),
    remove: (name) => store.delete(name),
  };
}

/** JSON ファイル永続化モックバックエンド（CLI 結合テスト用）。 */
export function createFileUserEnvBackend(filePath) {
  const load = () => (existsSync(filePath) ? JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) : {});
  const save = (obj) => {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  };
  return {
    kind: "file-mock",
    location: filePath,
    read(name) {
      const obj = load();
      return Object.prototype.hasOwnProperty.call(obj, name) ? String(obj[name]) : null;
    },
    write(name, value) {
      const obj = load();
      obj[name] = String(value);
      save(obj);
    },
    remove(name) {
      const obj = load();
      const existed = Object.prototype.hasOwnProperty.call(obj, name);
      delete obj[name];
      save(obj);
      return existed;
    },
  };
}

/** Windows ユーザー環境変数バックエンド。名前と値は環境変数経由で PowerShell へ渡し、文字列補間を避ける。 */
export function createWindowsUserEnvBackend() {
  if (process.platform !== "win32") {
    throw new Error("Windows ユーザー環境変数バックエンドは win32 でのみ利用できます。");
  }
  const runPs = (script, extraEnv) =>
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
  return {
    kind: "windows-user-env",
    location: "HKCU\\Environment",
    read(name) {
      const out = runPs(
        "$v = [Environment]::GetEnvironmentVariable($env:UA_ENV_NAME, 'User'); " +
          "if ($null -eq $v) { Write-Output 'null' } else { @{ value = $v } | ConvertTo-Json -Compress }",
        { UA_ENV_NAME: name }
      );
      return !out || out === "null" ? null : String(JSON.parse(out).value);
    },
    write(name, value) {
      runPs("[Environment]::SetEnvironmentVariable($env:UA_ENV_NAME, $env:UA_ENV_VALUE, 'User')", {
        UA_ENV_NAME: name,
        UA_ENV_VALUE: String(value),
      });
    },
    remove(name) {
      runPs("[Environment]::SetEnvironmentVariable($env:UA_ENV_NAME, $null, 'User')", { UA_ENV_NAME: name });
      return true;
    },
  };
}

/**
 * 既定バックエンドを解決する。
 * UNITY_ACCELERATOR_MOCK_REGISTRY は HKCU 全体の差し替えとして扱い、指定時は HKCU\Environment にも触れない
 * （明示の UNITY_ACCELERATOR_MOCK_USER_ENV が無ければ、その隣のファイルへ書く）。
 */
export function resolveUserEnvBackend({ env = process.env, platform = process.platform } = {}) {
  if (env.UNITY_ACCELERATOR_MOCK_USER_ENV) return createFileUserEnvBackend(env.UNITY_ACCELERATOR_MOCK_USER_ENV);
  if (env.UNITY_ACCELERATOR_MOCK_REGISTRY) {
    return createFileUserEnvBackend(`${env.UNITY_ACCELERATOR_MOCK_REGISTRY}.user-env.json`);
  }
  if (platform === "win32") return createWindowsUserEnvBackend();
  return null;
}

/** 取り込み結果キャッシュ上書きの現状を読む。 */
export function readImportResultCaching(backend) {
  if (!backend) {
    return {
      supported: false,
      name: IMPORT_RESULT_CACHING_ENV,
      reason: "この OS ではユーザー環境変数の自動設定に未対応です（シェルの設定で export してください）。",
    };
  }
  const value = backend.read(IMPORT_RESULT_CACHING_ENV);
  return {
    supported: true,
    backend: backend.kind,
    location: backend.location,
    name: IMPORT_RESULT_CACHING_ENV,
    value,
    enabled: value === IMPORT_RESULT_CACHING_VALUE,
  };
}

/** UNITY_CACHE_SERVER_IMPORT_RESULT_CACHING_ENABLED=1 をユーザースコープへ冪等に入れる。 */
export function applyImportResultCaching(backend, { dryRun = false } = {}) {
  const before = readImportResultCaching(backend);
  if (!before.supported) return { ...before, dryRun, changed: false };
  const changed = !before.enabled;
  if (changed && !dryRun) backend.write(IMPORT_RESULT_CACHING_ENV, IMPORT_RESULT_CACHING_VALUE);
  const after = dryRun
    ? { ...before, value: IMPORT_RESULT_CACHING_VALUE, enabled: true }
    : readImportResultCaching(backend);
  return { supported: true, dryRun, changed, before, after };
}

/**
 * 上書きを外す。値が本ツールの入れる "1" のときだけ消し、利用者が別の値を入れていれば残す。
 */
export function clearImportResultCaching(backend, { dryRun = false } = {}) {
  const before = readImportResultCaching(backend);
  if (!before.supported) return { ...before, dryRun, changed: false };
  const changed = before.enabled;
  if (changed && !dryRun) backend.remove(IMPORT_RESULT_CACHING_ENV);
  const after = dryRun
    ? { ...before, value: changed ? null : before.value, enabled: false }
    : readImportResultCaching(backend);
  return {
    supported: true,
    dryRun,
    changed,
    keptForeignValue: !changed && before.value !== null ? before.value : null,
    before,
    after,
  };
}
