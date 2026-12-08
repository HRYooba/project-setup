// unity-accelerator: 設定生成・非破壊マージ・バリデーション・4GB超ヘッドルーム検査のユニットテスト。

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GIB } from "../skills/setup-unity/accelerator/lib/constants.mjs";
import {
  acceleratorCfgPath,
  formatBytes,
  loadManagerConfig,
  parseByteSize,
  saveManagerAndAcceleratorConfig,
} from "../skills/setup-unity/accelerator/lib/config.mjs";
import { tempDir } from "./helpers.mjs";

test("既定設定は 127.0.0.1:10080 / HTTP 18080 / 上限 50 GiB / 退避目標 40 GiB", () => {
  const home = tempDir("ua-cfg-default-");
  const { config, warnings, exists } = loadManagerConfig(home);
  assert.equal(exists, false);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 10080);
  assert.equal(config.httpPort, 18080);
  assert.equal(config.maxCacheBytes, 50 * GIB);
  assert.equal(config.evictUntilBytes, 40 * GIB);
  assert.equal(config.minFreePercent, 5);
  assert.deepEqual(warnings, []);
});

test("parseByteSize / formatBytes は GB・GiB・MB・生バイトを正しく変換し不正値を拒否する", () => {
  assert.equal(parseByteSize("50GB"), 50 * GIB);
  assert.equal(parseByteSize("50 GiB"), 50 * GIB);
  assert.equal(parseByteSize("1024MiB"), GIB);
  assert.equal(parseByteSize(123456), 123456);
  assert.equal(formatBytes(50 * GIB), "50.00 GiB");
  assert.throws(() => parseByteSize("0GB"));
  assert.throws(() => parseByteSize("-10GB"));
  assert.throws(() => parseByteSize("abc"));
});

test("unity-accelerator.cfg の既存キー（AgentID 等）を温存して非破壊マージする", () => {
  const home = tempDir("ua-cfg-merge-");
  const customPersist = join(home, "custom-persist");
  const customCache = join(home, "custom-cache");
  mkdirSync(customPersist, { recursive: true });
  writeFileSync(
    join(customPersist, "unity-accelerator.cfg"),
    JSON.stringify({
      AgentID: "host_id_keep",
      AgentName: "dev-machine",
      DashboardPassword: "hashed-secret-keep",
      LastUsedProtobufPort: 10080,
    }),
    "utf8"
  );

  const res = saveManagerAndAcceleratorConfig(home, {
    persistDir: customPersist,
    cacheDir: customCache,
    maxCacheBytes: 60 * GIB,
  });

  assert.equal(res.dryRun, false);
  const written = JSON.parse(readFileSync(acceleratorCfgPath(res.config), "utf8"));
  assert.equal(written.AgentID, "host_id_keep");
  assert.equal(written.AgentName, "dev-machine");
  assert.equal(written.DashboardPassword, "hashed-secret-keep");
  assert.equal(written.IP, "127.0.0.1");
  assert.equal(written.ProtobufPort, 10080);
  assert.equal(written.HTTPPort, 18080);
  assert.equal(written.CacheDir, customCache);
  assert.equal(written.CacheMaxUsedBytes, 60 * GIB);
  assert.equal(written.CacheEvictUntilUsedBytes, 48 * GIB);
  assert.equal(written.DisableUsageStats, true);
});

test("loopback 以外の host は既定で拒否し、明示許可時は警告を出す", () => {
  const home = tempDir("ua-cfg-loopback-");
  assert.throws(() => saveManagerAndAcceleratorConfig(home, { host: "0.0.0.0" }), /loopback 以外/);

  const res = saveManagerAndAcceleratorConfig(
    home,
    { host: "0.0.0.0" },
    { allowNonLoopback: true, dryRun: true }
  );
  assert.equal(res.config.host, "0.0.0.0");
  assert.ok(res.warnings.some((w) => /ファイアウォール/.test(w)));
});

test("上限容量や退避ヘッドルームが 4.17 GiB 未満なら警告し、不正な退避目標は拒否する", () => {
  const home = tempDir("ua-cfg-headroom-");
  const small = saveManagerAndAcceleratorConfig(home, { maxCacheBytes: 8 * GIB }, { dryRun: true });
  assert.ok(small.warnings.some((w) => /推奨最小値/.test(w)));
  assert.ok(small.warnings.some((w) => /4\.17 GiB 未満/.test(w)));

  assert.throws(
    () => saveManagerAndAcceleratorConfig(home, { maxCacheBytes: 50 * GIB, evictUntilBytes: 50 * GIB }),
    /未満である必要があります/
  );
});

test("dryRun=true では manager.json も unity-accelerator.cfg も書き込まない", () => {
  const home = tempDir("ua-cfg-dry-");
  const res = saveManagerAndAcceleratorConfig(home, { maxCacheBytes: 70 * GIB }, { dryRun: true });
  assert.equal(res.dryRun, true);
  assert.equal(existsSync(res.managerConfigPath), false);
  assert.equal(existsSync(res.acceleratorConfigPath), false);
});
