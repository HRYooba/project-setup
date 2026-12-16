// 子 worktree へ StreamingAssets をリンクする post-checkout 処理の検証。
//
// 実際の git worktree add で確かめる。hook は setup-github の post-checkout（post-checkout.d の
// 呼び出し口）と setup-unity の unity-shared-assets.mjs をそのまま .githooks/ へ置いてコミットする
// （子 worktree はコミット済みの hook で動くため）。
//
// リンクの確認は lstat の isSymbolicLink と realpath の一致で行う（Windows の junction も
// Node からは symlink に見えるので、同じ判定で両方を確かめられる）。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { APPLY, APPLY_UNITY, PLUGIN_ROOT, tempDir, writeFileUnder } from "./helpers.mjs";
/* global process */

const DISPATCHER = join(PLUGIN_ROOT, "skills", "setup-github", "templates", "base", "githooks", "post-checkout");
const SCRIPT_REL = ".githooks/post-checkout.d/unity-shared-assets.mjs";
const SCRIPT = join(PLUGIN_ROOT, "skills", "setup-unity", "templates", "repo", ...SCRIPT_REL.split("/"));
const SA = "Assets/StreamingAssets";

function git(cwd, ...args) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function gitOk(cwd, ...args) {
  const r = git(cwd, ...args);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r;
}

/**
 * hook を入れた Unity リポジトリを作る。
 *   tracked: コミットするファイル（相対パス → 中身）
 *   local:   コミット後に置くファイル（ignore 済みの素材。本体 worktree にだけある）
 */
function unityRepo({ gitignore, tracked = {}, local = {}, unityRoot = "", extraHooks = {} }) {
  const repo = join(tempDir("unity-shared-assets-"), "main");
  mkdirSync(repo, { recursive: true });
  const at = (rel) => (unityRoot ? `${unityRoot}/${rel}` : rel);
  writeFileUnder(repo, at("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.18f1\n");
  writeFileUnder(repo, ".gitignore", gitignore);
  for (const [rel, body] of Object.entries(tracked)) writeFileUnder(repo, rel, body);
  writeFileUnder(repo, ".githooks/post-checkout", readFileSync(DISPATCHER, "utf8"));
  writeFileUnder(repo, SCRIPT_REL, readFileSync(SCRIPT, "utf8"));
  for (const [rel, body] of Object.entries(extraHooks)) writeFileUnder(repo, rel, body);
  chmodSync(join(repo, ".githooks", "post-checkout"), 0o755);

  gitOk(repo, "init", "-q", "-b", "main", ".");
  gitOk(repo, "config", "user.email", "t@t");
  gitOk(repo, "config", "user.name", "t");
  gitOk(repo, "config", "core.hooksPath", ".githooks");
  gitOk(repo, "config", "core.autocrlf", "false");
  gitOk(repo, "add", "-A");
  gitOk(repo, "update-index", "--chmod=+x", ".githooks/post-checkout");
  gitOk(repo, "commit", "-qm", "init");
  for (const [rel, body] of Object.entries(local)) writeFileUnder(repo, rel, body);
  return repo;
}

function addWorktree(repo, name = "child") {
  const child = join(dirname(repo), name);
  const res = git(repo, "worktree", "add", "-q", "-b", name, child);
  assert.equal(res.status, 0, `worktree add: ${res.stderr}`);
  return { child, res };
}

function assertLinked(child, repo, rel) {
  const p = join(child, ...rel.split("/"));
  assert.ok(existsSync(p), `${rel} が子 worktree に無い`);
  assert.ok(lstatSync(p).isSymbolicLink(), `${rel} がリンクになっていない`);
  assert.equal(realpathSync(p), realpathSync(join(repo, ...rel.split("/"))));
}

function assertNotLinked(child, rel) {
  const p = join(child, ...rel.split("/"));
  if (!existsSync(p)) return;
  assert.ok(!lstatSync(p).isSymbolicLink(), `${rel} がリンクになっている`);
}

function assertClean(cwd) {
  assert.equal(gitOk(cwd, "status", "--porcelain").stdout, "", `git status が汚れている（${cwd}）`);
}

test("StreamingAssets 丸ごと ignore・追跡 0 件なら StreamingAssets をリンクする", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n/Assets/StreamingAssets.meta\n",
    local: { [`${SA}/Video/a.mp4`]: "v", [`${SA}/data.json`]: "{}" },
  });
  const { child } = addWorktree(repo);
  assertLinked(child, repo, SA);
  assert.equal(readFileSync(join(child, SA, "Video", "a.mp4"), "utf8"), "v");
  assertClean(child);
  assertClean(repo);
  // dir 専用パターン（末尾 /）は symlink に当たらないので info/exclude で補う。
  // junction は git からディレクトリに見えるため Windows では補わない。
  const exclude = join(repo, ".git", "info", "exclude");
  const excluded = existsSync(exclude) && readFileSync(exclude, "utf8").split(/\r?\n/).includes(`/${SA}`);
  assert.equal(excluded, process.platform !== "win32");
});

test("サブディレクトリにある Unity プロジェクトも検出する", () => {
  const repo = unityRepo({
    unityRoot: "unity/SMCSim",
    gitignore: "unity/SMCSim/Assets/StreamingAssets\n",
    local: { [`unity/SMCSim/${SA}/a.bin`]: "x" },
  });
  const { child } = addWorktree(repo);
  assertLinked(child, repo, `unity/SMCSim/${SA}`);
  assertClean(child);
});

test("StreamingAssets/Video だけ ignore なら Video だけをリンクし、ignore 済みの Video.meta を複製する", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/Video/\n/Assets/StreamingAssets/Video.meta\n",
    tracked: { [`${SA}/config.json`]: "{}", "Assets/StreamingAssets.meta": "guid: sa\n" },
    local: { [`${SA}/Video/a.mp4`]: "v", [`${SA}/Video.meta`]: "guid: video\n" },
  });
  const { child } = addWorktree(repo);
  assertLinked(child, repo, `${SA}/Video`);
  assertNotLinked(child, SA);
  assert.equal(readFileSync(join(child, SA, "config.json"), "utf8"), "{}");
  assert.equal(readFileSync(join(child, SA, "Video.meta"), "utf8"), "guid: video\n");
  assertClean(child);
});

test("追跡ファイルと ignore 済みファイルが混在する Video はリンクせず警告する", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/Video/*\n!/Assets/StreamingAssets/Video/Preshow.mp4\n",
    tracked: { [`${SA}/Video/Preshow.mp4`]: "pre" },
    local: { [`${SA}/Video/Main.mp4`]: "main" },
  });
  const { child, res } = addWorktree(repo);
  assertNotLinked(child, SA);
  assertNotLinked(child, `${SA}/Video`);
  assert.equal(readFileSync(join(child, SA, "Video", "Preshow.mp4"), "utf8"), "pre");
  assert.ok(!existsSync(join(child, SA, "Video", "Main.mp4")));
  assert.match(res.stderr, /Assets\/StreamingAssets\/Video は追跡ファイルと ignore 済みファイルが混在する/);
  assertClean(child);
  assertClean(repo);
});

test("StreamingAssets を ignore していない標準構成では何もリンクしない", () => {
  const repo = unityRepo({
    gitignore: "/Library/\n",
    tracked: { [`${SA}/config.json`]: "{}", [`${SA}/Sub/b.txt`]: "b" },
  });
  const { child } = addWorktree(repo);
  assertNotLinked(child, SA);
  assertNotLinked(child, `${SA}/Sub`);
  assert.equal(readFileSync(join(child, SA, "Sub", "b.txt"), "utf8"), "b");
  assertClean(child);
});

test("StreamingAssets.meta だけ追跡していても StreamingAssets をリンクする", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n",
    tracked: { "Assets/StreamingAssets.meta": "guid: sa\n" },
    local: { [`${SA}/a.bin`]: "x" },
  });
  const { child } = addWorktree(repo);
  assertLinked(child, repo, SA);
  assert.equal(readFileSync(join(child, "Assets", "StreamingAssets.meta"), "utf8"), "guid: sa\n");
  assertClean(child);
});

test("子 worktree に既にあるものは上書きせず、再実行しても壊さない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n",
    local: { [`${SA}/a.bin`]: "main" },
  });
  const { child } = addWorktree(repo);
  assertLinked(child, repo, SA);

  // 2 回目の checkout（ブランチ切替）でもリンクはそのまま
  gitOk(child, "checkout", "-q", "-b", "child-2");
  assertLinked(child, repo, SA);

  // 子側の実体へ置き換えたものは、次の checkout でも上書きしない
  rmSync(join(child, SA), { recursive: false, force: true });
  writeFileUnder(child, `${SA}/a.bin`, "child");
  gitOk(child, "checkout", "-q", "-b", "child-3");
  assertNotLinked(child, SA);
  assert.equal(readFileSync(join(child, SA, "a.bin"), "utf8"), "child");
  assert.equal(readFileSync(join(repo, SA, "a.bin"), "utf8"), "main");
});

test("本体 worktree の checkout では何もしない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n",
    local: { [`${SA}/a.bin`]: "x" },
  });
  const res = gitOk(repo, "checkout", "-q", "-b", "other");
  assert.doesNotMatch(res.stdout + res.stderr, /unity-shared-assets/);
  assertNotLinked(repo, SA);
  assertClean(repo);
});

test("設定ファイルの paths に書いた ignore 済みディレクトリもリンクし、リポジトリ外を指すものは捨てる", () => {
  const repo = unityRepo({
    gitignore: "/Assets/Movies/\n/Assets/Tracked/*\n!/Assets/Tracked/keep.txt\n",
    tracked: {
      ".claude/worktree-shared-assets.json": JSON.stringify({
        paths: ["Assets/Movies", "Assets/Tracked", "../outside", "Assets/Missing"],
      }),
      "Assets/Tracked/keep.txt": "k",
    },
    local: { "Assets/Movies/m.mp4": "m", "Assets/Tracked/big.bin": "b" },
  });
  const { child, res } = addWorktree(repo);
  assertLinked(child, repo, "Assets/Movies");
  assertNotLinked(child, "Assets/Tracked");
  assert.match(res.stderr, /"\.\.\/outside" はリポジトリ内の相対パスではない/);
  assert.match(res.stderr, /Assets\/Tracked は配下に追跡ファイルが 1 件ある/);
  assert.doesNotMatch(res.stderr, /Assets\/Missing/);
  assertClean(child);
});

test("post-checkout.d のスクリプトが失敗しても worktree add は成功し、後続のスクリプトも走る", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n",
    local: { [`${SA}/a.bin`]: "x" },
    extraHooks: { ".githooks/post-checkout.d/00-fail.mjs": "throw new Error('boom');\n" },
  });
  const { child, res } = addWorktree(repo);
  assert.match(res.stderr, /00-fail\.mjs が失敗しました/);
  assertLinked(child, repo, SA);
});

test("worktree remove --force はリンク先（本体の素材）を消さない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n",
    local: { [`${SA}/Video/a.mp4`]: "v" },
  });
  const { child } = addWorktree(repo);
  assertLinked(child, repo, SA);
  gitOk(repo, "worktree", "remove", "--force", child);
  assert.equal(readFileSync(join(repo, SA, "Video", "a.mp4"), "utf8"), "v");
});

test("setup-unity はスクリプトを git のルートの .githooks/post-checkout.d へ置く", () => {
  const root = tempDir("unity-shared-assets-apply-");
  const unity = join(root, "unity", "SMCSim");
  writeFileUnder(unity, "ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 6000.3.18f1\n");
  gitOk(root, "init", "-q", ".");

  const withoutDispatcher = spawnSync(process.execPath, [APPLY_UNITY, unity], { encoding: "utf8" });
  assert.equal(withoutDispatcher.status, 0, withoutDispatcher.stderr);
  assert.equal(readFileSync(join(root, ...SCRIPT_REL.split("/")), "utf8"), readFileSync(SCRIPT, "utf8"));
  assert.ok(!existsSync(join(unity, ".githooks")));
  assert.match(withoutDispatcher.stdout, /post-checkout\.d を呼ばないため/);

  const github = spawnSync(process.execPath, [APPLY, root], { encoding: "utf8" });
  assert.equal(github.status, 0, github.stderr);
  const withDispatcher = spawnSync(process.execPath, [APPLY_UNITY, unity], { encoding: "utf8" });
  assert.equal(withDispatcher.status, 0, withDispatcher.stderr);
  assert.doesNotMatch(withDispatcher.stdout, /post-checkout\.d を呼ばないため/);
  // setup-github の再適用で post-checkout.d が消えない
  assert.ok(existsSync(join(root, ...SCRIPT_REL.split("/"))));
  assert.equal(readFileSync(join(root, ".githooks", "post-checkout"), "utf8"), readFileSync(DISPATCHER, "utf8"));
});
