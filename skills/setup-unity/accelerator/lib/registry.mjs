// Unity Editor グローバル Cache Server 設定（Windows レジストリ）の読み書きと抽象化。
//
// Unity 6000.3 / 6000.6 の AssetPipelinePreferences.cs および実機検証より:
//   - キー: HKCU\Software\Unity Technologies\Unity Editor 5.x
//   - EditorPrefs の値名ハッシュ: djb2 XOR（h = 5381; h = ((h * 33) ^ byte) >>> 0）→ `<name>_h<uint32>`
//   - CacheServer2Mode_h2556075229: REG_DWORD（Enabled = 0, Disabled = 1）
//   - CacheServer2IPAddress_h2809335089: REG_BINARY（UTF-8 + 末尾 0x00）
//
// 各 Unity プロジェクトの ProjectSettings/EditorSettings.asset は初期値 m_CacheServerMode: 0
// （Use global settings）のため、このグローバル設定を入れるだけでリポジトリ無変更のまま全案件へ効く。
// Accelerator が停止中でも Unity は自動的にローカル取り込みへフォールバックする。
//
// テストやドライランではバックエンドを差し替えることで、ライブのホスト環境を一切汚さない。
// 依存なし（Node 標準のみ）。

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  CACHE_SERVER2_IP_PREF,
  CACHE_SERVER2_MODE,
  CACHE_SERVER2_MODE_PREF,
  DEFAULT_HOST,
  DEFAULT_PORT,
  UNITY_EDITOR_PREFS_REG_KEY_WIN,
  UNITY_EDITOR_PREFS_REG_PATH_PS,
} from "./constants.mjs";
/* global Buffer, process */

/** Unity EditorPrefs の値名ハッシュ（djb2 XOR, uint32）。 */
export function unityEditorPrefsHash(name) {
  const bytes = Buffer.from(String(name), "utf8");
  let h = 5381;
  for (const b of bytes) {
    h = (Math.imul(h, 33) ^ b) >>> 0;
  }
  return h;
}

export function unityEditorPrefsValueName(name) {
  return `${name}_h${unityEditorPrefsHash(name)}`;
}

export const MODE_VALUE_NAME = unityEditorPrefsValueName(CACHE_SERVER2_MODE_PREF);
export const IP_VALUE_NAME = unityEditorPrefsValueName(CACHE_SERVER2_IP_PREF);

/** Unity EditorPrefs.SetString の Windows REG_BINARY 表現（UTF-8 + NUL 終端）。 */
export function encodeUnityStringBinary(str) {
  const utf8 = Buffer.from(String(str), "utf8");
  return Buffer.concat([utf8, Buffer.from([0])]);
}

export function decodeUnityStringBinary(buf) {
  if (buf === null || buf === undefined) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.subarray(0, end).toString("utf8");
}

export function normalizeEndpoint(endpoint) {
  const s = String(endpoint ?? "").trim();
  const m = s.match(/^([^:\s]+):(\d{1,5})$/);
  if (!m) {
    throw new Error(`endpoint の形式が不正です: "${endpoint}"（例: ${DEFAULT_HOST}:${DEFAULT_PORT}）`);
  }
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`endpoint のポート番号が不正です: ${port}`);
  }
  return `${m[1]}:${port}`;
}

/** メモリ上のモックバックエンド（ユニットテスト用）。 */
export function createMemoryRegistryBackend(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, v);
  }
  return {
    kind: "memory",
    keyPath: UNITY_EDITOR_PREFS_REG_KEY_WIN,
    readValue(valueName) {
      return store.has(valueName) ? store.get(valueName) : null;
    },
    writeDword(valueName, num) {
      store.set(valueName, { type: "DWord", value: num >>> 0 });
    },
    writeBinary(valueName, buf) {
      store.set(valueName, { type: "Binary", value: Buffer.from(buf) });
    },
    deleteValue(valueName) {
      const existed = store.has(valueName);
      store.delete(valueName);
      return existed;
    },
    snapshot() {
      return Object.fromEntries(store.entries());
    },
  };
}

/** JSON ファイル永続化モックバックエンド（CLI 結合テスト用: UNITY_ACCELERATOR_MOCK_REGISTRY）。 */
export function createFileRegistryBackend(filePath) {
  function load() {
    if (!existsSync(filePath)) return {};
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  }
  function save(obj) {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  }
  return {
    kind: "file-mock",
    keyPath: filePath,
    readValue(valueName) {
      const obj = load();
      const entry = obj[valueName];
      if (!entry) return null;
      if (entry.type === "Binary") {
        return { type: "Binary", value: Buffer.from(entry.base64, "base64") };
      }
      return { type: entry.type, value: entry.value };
    },
    writeDword(valueName, num) {
      const obj = load();
      obj[valueName] = { type: "DWord", value: num >>> 0 };
      save(obj);
    },
    writeBinary(valueName, buf) {
      const obj = load();
      obj[valueName] = { type: "Binary", base64: Buffer.from(buf).toString("base64") };
      save(obj);
    },
    deleteValue(valueName) {
      const obj = load();
      const existed = Object.prototype.hasOwnProperty.call(obj, valueName);
      delete obj[valueName];
      save(obj);
      return existed;
    },
  };
}

/**
 * Windows レジストリバックエンド。
 * 引数は環境変数経由で PowerShell へ渡し、文字列補間によるコマンドインジェクションを防ぐ。
 */
export function createWindowsRegistryBackend({ regPathPs = UNITY_EDITOR_PREFS_REG_PATH_PS } = {}) {
  if (process.platform !== "win32") {
    throw new Error("Windows レジストリバックエンドは win32 でのみ利用できます。");
  }

  function runPs(script, extraEnv = {}) {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, UA_REG_PATH: regPathPs, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return out.trim();
  }

  return {
    kind: "windows-registry",
    keyPath: UNITY_EDITOR_PREFS_REG_KEY_WIN,
    readValue(valueName) {
      const script = [
        "$p = $env:UA_REG_PATH; $n = $env:UA_REG_NAME",
        "if (-not (Test-Path -LiteralPath $p)) { Write-Output 'null'; exit 0 }",
        "$k = Get-Item -LiteralPath $p",
        "if ($k.GetValueNames() -notcontains $n) { Write-Output 'null'; exit 0 }",
        "$kind = [string]$k.GetValueKind($n)",
        "$val = $k.GetValue($n)",
        // if と else は同じ文に置く。"; " で区切ると else が独立したコマンドとして解釈され、値がある時だけ失敗する。
        "if ($kind -eq 'Binary') { $b64 = [Convert]::ToBase64String([byte[]]$val); @{ type='Binary'; base64=$b64 } | ConvertTo-Json -Compress } " +
          "else { @{ type=$kind; value=$val } | ConvertTo-Json -Compress }",
      ].join("; ");
      const raw = runPs(script, { UA_REG_NAME: valueName });
      if (!raw || raw === "null") return null;
      const parsed = JSON.parse(raw);
      if (parsed.type === "Binary") {
        return { type: "Binary", value: Buffer.from(parsed.base64, "base64") };
      }
      return parsed;
    },
    writeDword(valueName, num) {
      const script = [
        "$p = $env:UA_REG_PATH; $n = $env:UA_REG_NAME; $v = [int]$env:UA_REG_VAL",
        "if (-not (Test-Path -LiteralPath $p)) { New-Item -Path $p -Force | Out-Null }",
        "New-ItemProperty -LiteralPath $p -Name $n -PropertyType DWord -Value $v -Force | Out-Null",
      ].join("; ");
      runPs(script, { UA_REG_NAME: valueName, UA_REG_VAL: String(num >>> 0) });
    },
    writeBinary(valueName, buf) {
      const script = [
        "$p = $env:UA_REG_PATH; $n = $env:UA_REG_NAME; $bytes = [Convert]::FromBase64String($env:UA_REG_B64)",
        "if (-not (Test-Path -LiteralPath $p)) { New-Item -Path $p -Force | Out-Null }",
        "New-ItemProperty -LiteralPath $p -Name $n -PropertyType Binary -Value $bytes -Force | Out-Null",
      ].join("; ");
      runPs(script, { UA_REG_NAME: valueName, UA_REG_B64: Buffer.from(buf).toString("base64") });
    },
    deleteValue(valueName) {
      const script = [
        "$p = $env:UA_REG_PATH; $n = $env:UA_REG_NAME",
        "if (-not (Test-Path -LiteralPath $p)) { Write-Output 'false'; exit 0 }",
        "$k = Get-Item -LiteralPath $p",
        "if ($k.GetValueNames() -notcontains $n) { Write-Output 'false'; exit 0 }",
        "Remove-ItemProperty -LiteralPath $p -Name $n -Force",
        "Write-Output 'true'",
      ].join("; ");
      return runPs(script, { UA_REG_NAME: valueName }) === "true";
    },
  };
}

/** 環境に応じて既定バックエンドを解決する（MOCK_REGISTRY 指定時はライブ環境へ触れない）。 */
export function resolveRegistryBackend({ env = process.env, platform = process.platform } = {}) {
  if (env.UNITY_ACCELERATOR_MOCK_REGISTRY) {
    return createFileRegistryBackend(env.UNITY_ACCELERATOR_MOCK_REGISTRY);
  }
  if (platform === "win32") {
    return createWindowsRegistryBackend();
  }
  return null;
}

/** Unity グローバル Cache Server 設定を読み取る。 */
export function readGlobalCacheServerSettings(backend) {
  if (!backend) {
    return {
      supported: false,
      reason: "この OS では自動レジストリ読み取り未対応です（Unity Preferences > Asset Pipeline から確認してください）。",
    };
  }
  const modeEntry = backend.readValue(MODE_VALUE_NAME);
  const ipEntry = backend.readValue(IP_VALUE_NAME);

  const modeValue = modeEntry && typeof modeEntry.value === "number" ? modeEntry.value : null;
  // AssetPipelinePreferences.cs: 未設定時の既定は CacheServer2Mode.Disabled (1)
  const effectiveMode = modeValue === null ? CACHE_SERVER2_MODE.DISABLED : modeValue;
  const enabled = effectiveMode === CACHE_SERVER2_MODE.ENABLED;
  const endpoint =
    ipEntry?.type === "Binary"
      ? decodeUnityStringBinary(ipEntry.value)
      : typeof ipEntry?.value === "string"
        ? ipEntry.value
        : null;

  return {
    supported: true,
    backend: backend.kind,
    keyPath: backend.keyPath,
    enabled,
    modeValue,
    modeLabel:
      modeValue === null
        ? "unset (default: Disabled)"
        : modeValue === CACHE_SERVER2_MODE.ENABLED
          ? "Enabled (0)"
          : modeValue === CACHE_SERVER2_MODE.DISABLED
            ? "Disabled (1)"
            : `Unknown (${modeValue})`,
    endpoint,
    valueNames: {
      mode: MODE_VALUE_NAME,
      ip: IP_VALUE_NAME,
    },
  };
}

/**
 * Unity グローバル Cache Server 設定を適用する（Enabled = 0 + host:port）。
 *
 * 既存環境保護ガード:
 *   既に CacheServer2Mode=Enabled(0) かつ別エンドポイント（例: 社内共有 Cache Server）が
 *   設定されている場合、force=true が明示されない限り上書きせず blocked=true を返す。
 */
export function applyGlobalCacheServerSettings(
  backend,
  { endpoint = `${DEFAULT_HOST}:${DEFAULT_PORT}`, dryRun = false, force = false } = {}
) {
  const normalized = normalizeEndpoint(endpoint);
  if (!backend) {
    return {
      supported: false,
      blocked: false,
      conflict: false,
      dryRun,
      reason: "この OS では自動レジストリ書き込み未対応です（Unity Preferences > Asset Pipeline から設定してください）。",
    };
  }
  const before = readGlobalCacheServerSettings(backend);
  const hasExternalEndpoint = Boolean(before.enabled && before.endpoint && before.endpoint !== normalized);

  if (hasExternalEndpoint && !force) {
    return {
      supported: true,
      blocked: true,
      conflict: true,
      changed: false,
      dryRun,
      keyPath: backend.keyPath,
      existingEndpoint: before.endpoint,
      requestedEndpoint: normalized,
      reason:
        `管理外の Unity グローバル Cache Server（${before.endpoint}）が既に有効なため上書きしません` +
        `（上書きする場合は --force を指定してください）。`,
      operations: [],
      before,
      after: before,
    };
  }

  const encodedIp = encodeUnityStringBinary(normalized);
  const operations = [
    { action: "set", name: MODE_VALUE_NAME, type: "DWord", value: CACHE_SERVER2_MODE.ENABLED },
    {
      action: "set",
      name: IP_VALUE_NAME,
      type: "Binary",
      value: normalized,
      bytesHex: encodedIp.toString("hex"),
    },
  ];
  const alreadyMatches = before.enabled && before.endpoint === normalized;
  if (!dryRun && !alreadyMatches) {
    backend.writeDword(MODE_VALUE_NAME, CACHE_SERVER2_MODE.ENABLED);
    backend.writeBinary(IP_VALUE_NAME, encodedIp);
  }
  const after = dryRun
    ? { ...before, enabled: true, modeValue: CACHE_SERVER2_MODE.ENABLED, endpoint: normalized }
    : readGlobalCacheServerSettings(backend);
  return {
    supported: true,
    blocked: false,
    conflict: false,
    forced: hasExternalEndpoint && force,
    overwroteEndpoint: hasExternalEndpoint && force ? before.endpoint : null,
    dryRun,
    changed: !alreadyMatches,
    keyPath: backend.keyPath,
    endpoint: normalized,
    operations,
    before,
    after,
  };
}

/** Unity グローバル Cache Server 設定を無効化する（Disabled = 1）。 */
export function disableGlobalCacheServerSettings(backend, { clearEndpoint = false, dryRun = false } = {}) {
  if (!backend) {
    return {
      supported: false,
      dryRun,
      reason: "この OS では自動レジストリ書き込み未対応です。",
    };
  }
  const before = readGlobalCacheServerSettings(backend);
  const operations = [
    { action: "set", name: MODE_VALUE_NAME, type: "DWord", value: CACHE_SERVER2_MODE.DISABLED },
  ];
  if (clearEndpoint) {
    operations.push({ action: "delete", name: IP_VALUE_NAME });
  }
  const alreadyMatches =
    before.modeValue === CACHE_SERVER2_MODE.DISABLED && (!clearEndpoint || before.endpoint === null);
  if (!dryRun && !alreadyMatches) {
    backend.writeDword(MODE_VALUE_NAME, CACHE_SERVER2_MODE.DISABLED);
    if (clearEndpoint) backend.deleteValue(IP_VALUE_NAME);
  }
  const after = dryRun
    ? {
        ...before,
        enabled: false,
        modeValue: CACHE_SERVER2_MODE.DISABLED,
        endpoint: clearEndpoint ? null : before.endpoint,
      }
    : readGlobalCacheServerSettings(backend);
  return {
    supported: true,
    dryRun,
    changed: !alreadyMatches,
    keyPath: backend.keyPath,
    operations,
    before,
    after,
  };
}
