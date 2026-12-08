// unity-accelerator: Unity 6 グローバル Cache Server 設定（EditorPrefs レジストリ）のユニットテスト。
//
// ライブのホスト Windows レジストリには一切触れず、メモリ／一時ファイルバックエンドで検証する。

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
/* global process */
import { CACHE_SERVER2_MODE } from "../skills/setup-unity/accelerator/lib/constants.mjs";
import {
  IP_VALUE_NAME,
  MODE_VALUE_NAME,
  applyGlobalCacheServerSettings,
  createFileRegistryBackend,
  createWindowsRegistryBackend,
  createMemoryRegistryBackend,
  decodeUnityStringBinary,
  disableGlobalCacheServerSettings,
  encodeUnityStringBinary,
  readGlobalCacheServerSettings,
  unityEditorPrefsHash,
  unityEditorPrefsValueName,
} from "../skills/setup-unity/accelerator/lib/registry.mjs";
import { tempDir } from "./helpers.mjs";

test("Unity EditorPrefs の djb2 XOR ハッシュは Unity 6 実機レジストリ値名と完全一致する", () => {
  // 実機 HKCU\Software\Unity Technologies\Unity Editor 5.x で観測済みの値名と突き合わせ。
  assert.equal(unityEditorPrefsValueName("GICacheMaximumSizeGB"), "GICacheMaximumSizeGB_h1121868111");
  assert.equal(unityEditorPrefsValueName("GICacheCompressionLevel"), "GICacheCompressionLevel_h2944332223");
  assert.equal(MODE_VALUE_NAME, "CacheServer2Mode_h2556075229");
  assert.equal(IP_VALUE_NAME, "CacheServer2IPAddress_h2809335089");
  assert.equal(unityEditorPrefsHash("CacheServer2Mode"), 2556075229);
});

test("REG_BINARY 文字列は UTF-8 + 末尾 NUL バイト（0x00）で往復変換される", () => {
  const encoded = encodeUnityStringBinary("127.0.0.1:10080");
  assert.equal(encoded[encoded.length - 1], 0x00);
  assert.equal(encoded.length, "127.0.0.1:10080".length + 1);
  assert.equal(decodeUnityStringBinary(encoded), "127.0.0.1:10080");
});

test("未設定時は Disabled 扱いとなり、apply で Enabled=0 と 127.0.0.1:10080 を冪等に適用する", () => {
  const backend = createMemoryRegistryBackend();

  const initial = readGlobalCacheServerSettings(backend);
  assert.equal(initial.enabled, false);
  assert.equal(initial.modeValue, null);
  assert.equal(initial.endpoint, null);

  // dry-run は書き込まない
  const dry = applyGlobalCacheServerSettings(backend, { endpoint: "127.0.0.1:10080", dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.changed, true);
  assert.equal(backend.readValue(MODE_VALUE_NAME), null);

  // 実適用（メモリモック）
  const applied = applyGlobalCacheServerSettings(backend, { endpoint: "127.0.0.1:10080" });
  assert.equal(applied.changed, true);
  assert.equal(backend.readValue(MODE_VALUE_NAME).value, CACHE_SERVER2_MODE.ENABLED);
  assert.equal(CACHE_SERVER2_MODE.ENABLED, 0);
  assert.equal(decodeUnityStringBinary(backend.readValue(IP_VALUE_NAME).value), "127.0.0.1:10080");

  // 再適用は冪等（changed=false）
  const again = applyGlobalCacheServerSettings(backend, { endpoint: "127.0.0.1:10080" });
  assert.equal(again.changed, false);
});

test("disable は Mode=1（Disabled）を書き込み、clearEndpoint 指定時のみ IP も削除する", () => {
  const backend = createMemoryRegistryBackend();
  applyGlobalCacheServerSettings(backend, { endpoint: "127.0.0.1:10080" });

  const disabledKeep = disableGlobalCacheServerSettings(backend);
  assert.equal(disabledKeep.changed, true);
  assert.equal(disabledKeep.after.enabled, false);
  assert.equal(disabledKeep.after.modeValue, CACHE_SERVER2_MODE.DISABLED);
  assert.equal(disabledKeep.after.endpoint, "127.0.0.1:10080");

  const disabledClear = disableGlobalCacheServerSettings(backend, { clearEndpoint: true });
  assert.equal(disabledClear.changed, true);
  assert.equal(disabledClear.after.endpoint, null);
  assert.equal(backend.readValue(IP_VALUE_NAME), null);
});

test("ファイル永続化モックバックエンドで別呼び出し間も状態を保持し、不正 endpoint を拒否する", () => {
  const file = join(tempDir("ua-reg-file-"), "mock-registry.json");
  const b1 = createFileRegistryBackend(file);
  applyGlobalCacheServerSettings(b1, { endpoint: "127.0.0.1:10080" });

  const b2 = createFileRegistryBackend(file);
  const state = readGlobalCacheServerSettings(b2);
  assert.equal(state.enabled, true);
  assert.equal(state.endpoint, "127.0.0.1:10080");

  assert.throws(() => applyGlobalCacheServerSettings(b2, { endpoint: "not-a-valid-endpoint" }), /不正/);
});

test("別の共有 Cache Server が Enabled(0) なら既定で上書きを拒否し、--force 時のみ上書きする", () => {
  const backend = createMemoryRegistryBackend();
  backend.writeDword(MODE_VALUE_NAME, CACHE_SERVER2_MODE.ENABLED);
  backend.writeBinary(IP_VALUE_NAME, encodeUnityStringBinary("192.168.10.50:10080"));

  // force=false（既定）→ 既存共有サーバを保護してブロック
  const blocked = applyGlobalCacheServerSettings(backend, { endpoint: "127.0.0.1:10080" });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.conflict, true);
  assert.equal(blocked.changed, false);
  assert.equal(blocked.existingEndpoint, "192.168.10.50:10080");
  assert.equal(readGlobalCacheServerSettings(backend).endpoint, "192.168.10.50:10080");

  // force=true + dryRun=true → 書き込まず計画だけ返す
  const dryForced = applyGlobalCacheServerSettings(backend, {
    endpoint: "127.0.0.1:10080",
    dryRun: true,
    force: true,
  });
  assert.equal(dryForced.blocked, false);
  assert.equal(dryForced.forced, true);
  assert.equal(readGlobalCacheServerSettings(backend).endpoint, "192.168.10.50:10080");

  // force=true → 明示上書きを許可
  const forced = applyGlobalCacheServerSettings(backend, {
    endpoint: "127.0.0.1:10080",
    force: true,
  });
  assert.equal(forced.blocked, false);
  assert.equal(forced.forced, true);
  assert.equal(forced.overwroteEndpoint, "192.168.10.50:10080");
  assert.equal(readGlobalCacheServerSettings(backend).endpoint, "127.0.0.1:10080");
});

test("別 IP が残っていても Mode=Disabled(1) なら競合扱いせず適用できる", () => {
  const backend = createMemoryRegistryBackend();
  backend.writeDword(MODE_VALUE_NAME, CACHE_SERVER2_MODE.DISABLED);
  backend.writeBinary(IP_VALUE_NAME, encodeUnityStringBinary("192.168.10.50:10080"));

  const applied = applyGlobalCacheServerSettings(backend, { endpoint: "127.0.0.1:10080" });
  assert.equal(applied.blocked, false);
  assert.equal(applied.changed, true);
  assert.equal(readGlobalCacheServerSettings(backend).endpoint, "127.0.0.1:10080");
});

test("Windows バックエンドは値が存在するときも読める（読み取り専用・既存の HKCU 値で確認）", { skip: process.platform !== "win32" }, () => {
  // 値が無い場合は早期 exit するため、値がある場合の分岐だけが壊れていても気づけない。
  // ホストを変えないよう、どの Windows にもある値を読むだけにする。
  const backend = createWindowsRegistryBackend({ regPathPs: "HKCU:\\Control Panel\\Desktop" });
  const value = backend.readValue("WheelScrollLines");
  assert.ok(value, "既存の値を読めなかった");
  assert.equal(value.type, "String");
  assert.equal(backend.readValue("project-setup-no-such-value"), null);
});
