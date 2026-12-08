// マシンローカルな配置パス解決。
//
// 既定はユーザー領域（Windows: %LOCALAPPDATA%\project-setup\unity-accelerator、
// POSIX: ~/.local/share/project-setup/unity-accelerator）。
// テストやカスタム配置では UNITY_ACCELERATOR_HOME または --home で差し替える。
//
// 依存なし（Node 標準のみ）。

import { homedir } from "node:os";
import { join, resolve } from "node:path";
/* global process */

export function defaultAcceleratorHome({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.UNITY_ACCELERATOR_HOME && env.UNITY_ACCELERATOR_HOME.trim()) {
    return resolve(env.UNITY_ACCELERATOR_HOME.trim());
  }
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return resolve(join(base, "project-setup", "unity-accelerator"));
  }
  if (platform === "darwin") {
    return resolve(join(home, "Library", "Application Support", "project-setup", "unity-accelerator"));
  }
  const xdg = env.XDG_DATA_HOME || join(home, ".local", "share");
  return resolve(join(xdg, "project-setup", "unity-accelerator"));
}

export function resolvePaths(homeDir) {
  const home = resolve(homeDir || defaultAcceleratorHome());
  const runtimeDir = join(home, "runtime");
  const defaultPersistDir = join(home, "persist");
  const defaultCacheDir = join(home, "cache");
  return {
    home,
    managerConfigPath: join(home, "manager.json"),
    runtimeDir,
    serverStatePath: join(runtimeDir, "server.json"),
    leasesDir: join(runtimeDir, "leases"),
    leasesLockPath: join(runtimeDir, "leases.lock"),
    logPath: join(runtimeDir, "accelerator.log"),
    defaultPersistDir,
    defaultCacheDir,
  };
}
