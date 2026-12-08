// unity-accelerator: 複数セッション共存時のアトミックなリース管理・陳腐化リース回収・
// 稼働中 Unity.exe ガードのユニットテスト。

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resolvePaths } from "../skills/setup-unity/accelerator/lib/paths.mjs";
import {
  acquireLease,
  evaluateStopSafety,
  listLeases,
  releaseLease,
  validateLeaseId,
} from "../skills/setup-unity/accelerator/lib/leases.mjs";
import { tempDir } from "./helpers.mjs";

test("複数セッションの同時 acquire が競合せず全員分のリースが保持される", async () => {
  const paths = resolvePaths(tempDir("ua-lease-concurrent-"));
  const alive = new Set([1001, 1002, 1003, 1004, 1005]);
  const isPidAlive = (pid) => alive.has(pid);

  await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      acquireLease(paths, {
        leaseId: `bot-${i}`,
        pid: 1000 + i,
        owner: `worker-${i}`,
        isPidAlive,
      })
    )
  );

  const { activeLeases, reaped } = await listLeases(paths, { isPidAlive });
  assert.equal(activeLeases.length, 5);
  assert.equal(reaped.length, 0);
});

test("他セッションが残存している間は停止を拒否し、全員解放で停止を許可する", async () => {
  const paths = resolvePaths(tempDir("ua-lease-coexist-"));
  const alive = new Set([2001, 2002]);
  const isPidAlive = (pid) => alive.has(pid);
  const noUnity = () => [];

  await acquireLease(paths, { leaseId: "bot-a", pid: 2001, isPidAlive });
  await acquireLease(paths, { leaseId: "bot-b", pid: 2002, isPidAlive });

  // bot-a だけ解放 → bot-b が残っているので停止不可
  const relA = await releaseLease(paths, { leaseId: "bot-a", isPidAlive });
  assert.equal(relA.released, true);
  assert.equal(relA.activeLeases.length, 1);

  const safety1 = evaluateStopSafety(paths, { isPidAlive, listUnityProcesses: noUnity });
  assert.equal(safety1.allowed, false);
  assert.match(safety1.reason, /有効リース: 1 件/);

  // bot-b も解放 → 停止可能
  await releaseLease(paths, { leaseId: "bot-b", isPidAlive });
  const safety2 = evaluateStopSafety(paths, { isPidAlive, listUnityProcesses: noUnity });
  assert.equal(safety2.allowed, true);
});

test("PID 死亡・TTL 期限切れ・破損 JSON の陳腐化リースと孤立ロックを自動回収する", async () => {
  const paths = resolvePaths(tempDir("ua-lease-stale-"));
  let currentNow = Date.parse("2026-12-08T12:00:00.000Z");
  const now = () => currentNow;
  const alive = new Set([3001, 3002]);
  const isPidAlive = (pid) => alive.has(pid);

  await acquireLease(paths, { leaseId: "alive-long", pid: 3001, ttlMs: 60_000, now, isPidAlive });
  await acquireLease(paths, { leaseId: "dead-soon", pid: 3002, ttlMs: 60_000, now, isPidAlive });
  await acquireLease(paths, { leaseId: "expire-soon", pid: 3001, ttlMs: 1_000, now, isPidAlive });

  // 破損リースと死んだプロセスの残骸ロックを人工配置
  writeFileSync(join(paths.leasesDir, "corrupt.json"), "{broken json", "utf8");
  mkdirSync(paths.runtimeDir, { recursive: true });
  writeFileSync(paths.leasesLockPath, JSON.stringify({ pid: 99999, acquiredAt: new Date(currentNow).toISOString() }));

  // 3002 が異常終了し、5 秒経過した状態を作る
  alive.delete(3002);
  currentNow += 5_000;

  const { activeLeases, reaped } = await listLeases(paths, { now, isPidAlive });
  assert.deepEqual(
    activeLeases.map((l) => l.leaseId),
    ["alive-long"]
  );
  const reasons = new Map(reaped.map((r) => [r.leaseId, r.reason]));
  assert.equal(reasons.get("dead-soon"), "dead-pid");
  assert.equal(reasons.get("expire-soon"), "expired");
  assert.equal(reasons.get("corrupt"), "corrupt");
});

test("稼働中 Unity.exe が残っていればリース 0 件でも停止を拒否し、--ignore-unity / --force で解除できる", () => {
  const paths = resolvePaths(tempDir("ua-lease-unity-guard-"));
  const twoUnities = () => [
    { pid: 4001, name: "Unity.exe" },
    { pid: 4002, name: "Unity.exe" },
  ];

  const blocked = evaluateStopSafety(paths, { listUnityProcesses: twoUnities });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /稼働中の Unity Editor が 2 件/);

  const ignored = evaluateStopSafety(paths, { ignoreUnity: true, listUnityProcesses: twoUnities });
  assert.equal(ignored.allowed, true);

  const forced = evaluateStopSafety(paths, { force: true, listUnityProcesses: twoUnities });
  assert.equal(forced.allowed, true);
});

test("パストラバーサル等の不正な leaseId を拒否する", () => {
  assert.equal(validateLeaseId("worker_01.main-a"), "worker_01.main-a");
  assert.throws(() => validateLeaseId("../escape"));
  assert.throws(() => validateLeaseId(".."));
  assert.throws(() => validateLeaseId("bad id"));
  assert.throws(() => validateLeaseId(""));
});
