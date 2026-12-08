// unity-accelerator: 取り込み結果キャッシュ上書き（ユーザー環境変数）のユニットテスト。
//
// ライブのホスト環境変数には書き込まず、メモリ／一時ファイルバックエンドで検証する。

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
/* global process */
import {
  IMPORT_RESULT_CACHING_ENV,
  applyImportResultCaching,
  clearImportResultCaching,
  createMemoryUserEnvBackend,
  createWindowsUserEnvBackend,
  readImportResultCaching,
  resolveUserEnvBackend,
} from "../skills/setup-unity/accelerator/lib/user-env.mjs";
import { tempDir } from "./helpers.mjs";

test("Unity が読む環境変数名と一致する", () => {
  assert.equal(IMPORT_RESULT_CACHING_ENV, "UNITY_CACHE_SERVER_IMPORT_RESULT_CACHING_ENABLED");
});

test("apply は dry-run で書かず、実適用で 1 を入れ、再適用は冪等", () => {
  const backend = createMemoryUserEnvBackend();
  assert.equal(readImportResultCaching(backend).enabled, false);

  const dry = applyImportResultCaching(backend, { dryRun: true });
  assert.equal(dry.changed, true);
  assert.equal(dry.after.enabled, true);
  assert.equal(backend.read(IMPORT_RESULT_CACHING_ENV), null);

  const applied = applyImportResultCaching(backend);
  assert.equal(applied.changed, true);
  assert.equal(backend.read(IMPORT_RESULT_CACHING_ENV), "1");

  assert.equal(applyImportResultCaching(backend).changed, false);
});

test("1 以外の値は apply で 1 へ直す", () => {
  const backend = createMemoryUserEnvBackend({ [IMPORT_RESULT_CACHING_ENV]: "0" });
  const res = applyImportResultCaching(backend);
  assert.equal(res.changed, true);
  assert.equal(res.before.value, "0");
  assert.equal(backend.read(IMPORT_RESULT_CACHING_ENV), "1");
});

test("clear は本ツールの値 1 だけを消し、別の値は残す", () => {
  const ours = createMemoryUserEnvBackend({ [IMPORT_RESULT_CACHING_ENV]: "1" });
  const dry = clearImportResultCaching(ours, { dryRun: true });
  assert.equal(dry.changed, true);
  assert.equal(ours.read(IMPORT_RESULT_CACHING_ENV), "1");
  const cleared = clearImportResultCaching(ours);
  assert.equal(cleared.changed, true);
  assert.equal(ours.read(IMPORT_RESULT_CACHING_ENV), null);
  assert.equal(clearImportResultCaching(ours).changed, false);

  const foreign = createMemoryUserEnvBackend({ [IMPORT_RESULT_CACHING_ENV]: "0" });
  const kept = clearImportResultCaching(foreign);
  assert.equal(kept.changed, false);
  assert.equal(kept.keptForeignValue, "0");
  assert.equal(foreign.read(IMPORT_RESULT_CACHING_ENV), "0");
});

test("モックレジストリ指定時は Windows でもユーザー環境変数の実機へ触れない", () => {
  const dir = tempDir("ua-user-env-");
  const viaRegistry = resolveUserEnvBackend({
    env: { UNITY_ACCELERATOR_MOCK_REGISTRY: join(dir, "reg.json") },
    platform: "win32",
  });
  assert.equal(viaRegistry.kind, "file-mock");

  const explicit = resolveUserEnvBackend({
    env: { UNITY_ACCELERATOR_MOCK_USER_ENV: join(dir, "env.json") },
    platform: "win32",
  });
  assert.equal(explicit.kind, "file-mock");
  applyImportResultCaching(explicit);
  assert.equal(resolveUserEnvBackend({ env: { UNITY_ACCELERATOR_MOCK_USER_ENV: join(dir, "env.json") } }).read(IMPORT_RESULT_CACHING_ENV), "1");

  assert.equal(readImportResultCaching(resolveUserEnvBackend({ env: {}, platform: "linux" })).supported, false);
});

test("Windows バックエンドは未設定のユーザー環境変数を null と読む（読み取り専用）", { skip: process.platform !== "win32" }, () => {
  const backend = createWindowsUserEnvBackend();
  assert.equal(backend.read("PROJECT_SETUP_NO_SUCH_VARIABLE"), null);
  assert.equal(typeof backend.read("TEMP"), "string");
});
