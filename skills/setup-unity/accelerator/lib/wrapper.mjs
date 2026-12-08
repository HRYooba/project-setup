// PC 固定パスの呼び出し口（unity-accel.cmd / unity-accel）と、それが呼ぶ CLI 一式の配置。
//
// 配備先の CLAUDE.md や他リポジトリの Worker は、プラグインのキャッシュパスを探さずに
// `<home>/bin/unity-accel(.cmd)` を叩く。プラグインのキャッシュはバージョン別ディレクトリで
// 更新のたびに場所が変わるため、ラッパーにキャッシュの絶対パスを埋めると更新で黙って壊れる。
// そこで cli.mjs と lib/ を `<home>/app/` へ複製し、ラッパーは自身の位置から相対で app を指す。
// 複製の鮮度はソースのハッシュで判定し、ずれていれば診断が partial（wrapper）を返す。
//
// 依存なし（Node 標準のみ）。

import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonStrict, writeJsonAtomic } from "./config.mjs";
/* global process */

export const WRAPPER_NAME = "unity-accel";
const RUNTIME_MANIFEST = "runtime.json";

/** この CLI 一式（cli.mjs と lib/）の置き場。 */
export function defaultSourceDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function sourceFiles(sourceDir) {
  const libDir = join(sourceDir, "lib");
  const libs = existsSync(libDir)
    ? readdirSync(libDir)
        .filter((n) => n.endsWith(".mjs"))
        .sort()
        .map((n) => `lib/${n}`)
    : [];
  return ["cli.mjs", ...libs];
}

/** CLI 一式の内容ハッシュ。改行コードの差は同一とみなす（checkout 設定で変わるため）。 */
export function computeSourceHash(sourceDir = defaultSourceDir()) {
  const h = createHash("sha256");
  for (const rel of sourceFiles(sourceDir)) {
    h.update(rel);
    h.update("\0");
    h.update(readFileSync(join(sourceDir, rel), "utf8").replace(/\r\n/g, "\n"));
    h.update("\0");
  }
  return h.digest("hex");
}

export function wrapperPaths(paths) {
  return {
    binDir: paths.binDir,
    appDir: paths.appDir,
    cmdPath: join(paths.binDir, `${WRAPPER_NAME}.cmd`),
    shPath: join(paths.binDir, WRAPPER_NAME),
    appCliPath: join(paths.appDir, "cli.mjs"),
    manifestPath: join(paths.appDir, RUNTIME_MANIFEST),
  };
}

// node は PATH から引く（絶対パスを埋めると Node の更新で壊れる）。
// --home には自分の置かれたホームを渡す。渡さないと既定ホームを解決し、一時ホームに置いたラッパーが
// 実ホームを書き換える。利用者の引数より前に置くので、利用者が --home を渡せばそちらが勝つ。
export function buildCmdWrapper() {
  return ["@echo off", `node "%~dp0..\\app\\cli.mjs" --home "%~dp0.." %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n");
}

export function buildShWrapper() {
  return [
    "#!/bin/sh",
    'here="$(dirname "$0")"',
    `exec node "$here/../app/cli.mjs" --home "$here/.." "$@"`,
    "",
  ].join("\n");
}

/** ラッパーと複製済み CLI の有無・鮮度を調べる（読み取りのみ）。 */
export function inspectWrapper(paths, { sourceDir = defaultSourceDir() } = {}) {
  const wp = wrapperPaths(paths);
  const sourceHash = computeSourceHash(sourceDir);
  let installedHash = null;
  try {
    installedHash = readJsonStrict(wp.manifestPath)?.sourceHash ?? null;
  } catch {
    installedHash = null;
  }
  const filesPresent = existsSync(wp.cmdPath) && existsSync(wp.shPath) && existsSync(wp.appCliPath);
  const contentCurrent =
    filesPresent &&
    readFileSync(wp.cmdPath, "utf8") === buildCmdWrapper() &&
    readFileSync(wp.shPath, "utf8") === buildShWrapper();
  return {
    ...wp,
    installed: filesPresent,
    current: Boolean(contentCurrent && installedHash === sourceHash),
    sourceHash,
    installedHash,
  };
}

/** ラッパーと CLI 一式を配置する（冪等。dryRun 時は計画だけ返す）。 */
export function installWrapper(paths, { dryRun = false, sourceDir = defaultSourceDir(), platform = process.platform } = {}) {
  const before = inspectWrapper(paths, { sourceDir });
  const action = before.current ? "unchanged" : before.installed ? "updated" : "created";
  if (dryRun || before.current) {
    return { ...before, action, dryRun };
  }

  // ラッパー経由で起動された CLI 自身が app にいる場合、複製元と複製先が同じになる。消すと自分を消す。
  const selfHosted = resolve(sourceDir).toLowerCase() === resolve(before.appDir).toLowerCase();
  if (!selfHosted) {
    rmSync(before.appDir, { recursive: true, force: true });
    mkdirSync(join(before.appDir, "lib"), { recursive: true });
    for (const rel of sourceFiles(sourceDir)) {
      cpSync(join(sourceDir, rel), join(before.appDir, rel));
    }
  }
  writeJsonAtomic(before.manifestPath, { sourceHash: before.sourceHash, sourceDir: resolve(sourceDir) });

  mkdirSync(before.binDir, { recursive: true });
  writeFileSync(before.cmdPath, buildCmdWrapper(), "utf8");
  writeFileSync(before.shPath, buildShWrapper(), "utf8");
  if (platform !== "win32") chmodSync(before.shPath, 0o755);

  return { ...inspectWrapper(paths, { sourceDir }), action, dryRun };
}
