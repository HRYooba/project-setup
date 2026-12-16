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
  readdirSync,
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

// 本体側 rel の中身がすべて子側から本体の実体として見える（rel 自体のリンクでも、
// 実ディレクトリの中身ごとのリンクでもよい。後者は dir 専用 ignore パターンの symlink 環境）。
function assertShared(child, repo, rel) {
  const src = join(repo, ...rel.split("/"));
  const dst = join(child, ...rel.split("/"));
  assert.ok(existsSync(dst), `${rel} が子 worktree に無い`);
  const entries = readdirSync(src);
  assert.ok(entries.length > 0);
  for (const name of entries) {
    assert.equal(realpathSync(join(dst, name)), realpathSync(join(src, name)), `${rel}/${name} が本体を指していない`);
  }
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
    gitignore: "/Assets/StreamingAssets\n/Assets/StreamingAssets.meta\n",
    local: { [`${SA}/Video/a.mp4`]: "v", [`${SA}/data.json`]: "{}" },
  });
  const { child } = addWorktree(repo);
  assertShared(child, repo, SA);
  assert.equal(readFileSync(join(child, SA, "Video", "a.mp4"), "utf8"), "v");
  assertClean(child);
  assertClean(repo);
});

// junction は git からディレクトリに見えるので当たる。symlink には当たらないので張らずに警告する。
test("末尾 / 付きの ignore パターンでも git status を汚さない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/\n",
    local: { [`${SA}/a.bin`]: "x" },
  });
  const { child, res } = addWorktree(repo);
  if (process.platform === "win32") {
    assertShared(child, repo, SA);
  } else {
    assert.ok(!existsSync(join(child, SA)));
    assert.match(res.stderr, /末尾 \/ 付きの ignore パターンは symlink に当たりません/);
  }
  assertClean(child);
  // 共有の git 設定（info/exclude）は書き換えない
  const exclude = join(repo, ".git", "info", "exclude");
  assert.ok(!existsSync(exclude) || !readFileSync(exclude, "utf8").includes(SA));
});

test("サブディレクトリにある Unity プロジェクトも検出する", () => {
  const repo = unityRepo({
    unityRoot: "unity/SMCSim",
    gitignore: "unity/SMCSim/Assets/StreamingAssets\nunity/SMCSim/Assets/Movies\n",
    tracked: {
      // Unity プロジェクトの .claude/ に置いた設定は、そのプロジェクトからの相対パスで読む
      "unity/SMCSim/.claude/worktree-shared-assets.json": JSON.stringify({ paths: ["Assets/Movies"] }),
    },
    local: { [`unity/SMCSim/${SA}/a.bin`]: "x", "unity/SMCSim/Assets/Movies/m.mp4": "m" },
  });
  const { child } = addWorktree(repo);
  assertShared(child, repo, `unity/SMCSim/${SA}`);
  assertShared(child, repo, "unity/SMCSim/Assets/Movies");
  assertClean(child);
});

test("StreamingAssets 直下の aa（Addressables のビルド出力）はリンクしない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/aa/*\n/Assets/StreamingAssets/aa.meta\n/Assets/StreamingAssets/Video\n",
    tracked: { [`${SA}/config.json`]: "{}" },
    local: { [`${SA}/aa/catalog.json`]: "{}", [`${SA}/Video/a.mp4`]: "v" },
  });
  const { child } = addWorktree(repo);
  assertShared(child, repo, `${SA}/Video`);
  assert.ok(!existsSync(join(child, SA, "aa")));
  assertClean(child);
});

test("StreamingAssets 丸ごと ignore でも aa があれば StreamingAssets ではなく aa 以外をリンクする", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    local: { [`${SA}/aa/catalog.json`]: "{}", [`${SA}/Video/a.mp4`]: "v", [`${SA}/data.json`]: "{}" },
  });
  const { child, res } = addWorktree(repo);
  assertNotLinked(child, SA);
  assertShared(child, repo, `${SA}/Video`);
  assert.ok(!existsSync(join(child, SA, "aa")));
  assert.ok(!existsSync(join(child, SA, "data.json"))); // 直下のファイルは共有しない
  assert.match(res.stderr, /丸ごとは張らず/); // git は hook の stdout を stderr へ流す
  assertClean(child);
});

test("Addressables を入れていれば aa が無くても StreamingAssets 丸ごとは張らない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    tracked: { "Packages/manifest.json": JSON.stringify({ dependencies: { "com.unity.addressables": "2.7.6" } }) },
    local: { [`${SA}/Video/a.mp4`]: "v" },
  });
  const { child } = addWorktree(repo);
  assertNotLinked(child, SA);
  assertShared(child, repo, `${SA}/Video`);
  assertClean(child);
});

test("StreamingAssets/Video だけ ignore なら Video だけをリンクし、ignore 済みの Video.meta を複製する", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/Video\n/Assets/StreamingAssets/Video.meta\n",
    tracked: { [`${SA}/config.json`]: "{}", "Assets/StreamingAssets.meta": "guid: sa\n" },
    local: { [`${SA}/Video/a.mp4`]: "v", [`${SA}/Video.meta`]: "guid: video\n" },
  });
  const { child, res } = addWorktree(repo);
  assertShared(child, repo, `${SA}/Video`);
  assertNotLinked(child, SA);
  assert.doesNotMatch(res.stderr, /混在/); // ignore 済みの Video.meta は混在に数えない
  assert.equal(readFileSync(join(child, SA, "config.json"), "utf8"), "{}");
  assert.equal(readFileSync(join(child, SA, "Video.meta"), "utf8"), "guid: video\n");
  assertClean(child);
});

// 末尾 / 付きの書き方（大林組 Postshow の実パターン）。symlink には当たらないので POSIX では張らない。
test("StreamingAssets/Video/ だけ ignore（末尾 /）なら Windows では Video をリンクし、他は張らずに警告する", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets/Video/\n",
    tracked: { [`${SA}/config.json`]: "{}" },
    local: { [`${SA}/Video/a.mp4`]: "v" },
  });
  const { child, res } = addWorktree(repo);
  if (process.platform === "win32") {
    assertShared(child, repo, `${SA}/Video`);
  } else {
    assert.ok(!existsSync(join(child, SA, "Video")));
    assert.match(res.stderr, /末尾 \/ 付きの ignore パターンは symlink に当たりません/);
  }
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
    gitignore: "/Library/\nThumbs.db\n",
    tracked: { [`${SA}/config.json`]: "{}", [`${SA}/Sub/b.txt`]: "b" },
    local: { [`${SA}/Thumbs.db`]: "t" },
  });
  const { child, res } = addWorktree(repo);
  // 名前だけのパターン（Thumbs.db など）に当たるファイルは混在の警告を出さない
  assert.doesNotMatch(res.stderr, /混在/);
  assertNotLinked(child, SA);
  assertNotLinked(child, `${SA}/Sub`);
  assert.equal(readFileSync(join(child, SA, "Sub", "b.txt"), "utf8"), "b");
  assertClean(child);
});

test("StreamingAssets.meta だけ追跡していても StreamingAssets をリンクする", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    tracked: { "Assets/StreamingAssets.meta": "guid: sa\n" },
    local: { [`${SA}/a.bin`]: "x" },
  });
  const { child } = addWorktree(repo);
  assertShared(child, repo, SA);
  assert.equal(readFileSync(join(child, "Assets", "StreamingAssets.meta"), "utf8"), "guid: sa\n");
  assertClean(child);
});

test("子 worktree に既にあるものは上書きせず、再実行しても壊さない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    local: { [`${SA}/a.bin`]: "main" },
  });
  const { child } = addWorktree(repo);
  assertShared(child, repo, SA);

  // 2 回目の checkout（ブランチ切替）でもリンクはそのまま
  const again = gitOk(child, "checkout", "-q", "-b", "child-2");
  assert.doesNotMatch(again.stderr, /unity-shared-assets\] 警告/);
  assertShared(child, repo, SA);

  // 子側の実体へ置き換えたものは、次の checkout でも上書きしない
  rmSync(join(child, SA), { recursive: true, force: true });
  writeFileUnder(child, `${SA}/a.bin`, "child");
  gitOk(child, "checkout", "-q", "-b", "child-3");
  assertNotLinked(child, SA);
  assert.equal(readFileSync(join(child, SA, "a.bin"), "utf8"), "child");
  assert.equal(readFileSync(join(repo, SA, "a.bin"), "utf8"), "main");
});

test("切替先のブランチで ignore されなくなったリンクは外す", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    local: { [`${SA}/a.bin`]: "x" },
  });
  gitOk(repo, "checkout", "-q", "-b", "no-ignore");
  writeFileUnder(repo, ".gitignore", "/Library/\n");
  gitOk(repo, "commit", "-qam", "stop ignoring");
  gitOk(repo, "checkout", "-q", "main");

  const { child } = addWorktree(repo);
  assertShared(child, repo, SA);
  const res = gitOk(child, "checkout", "-q", "no-ignore");
  assert.match(res.stderr, /ignore されていないため、本体へのリンクを外しました/);
  assert.ok(!existsSync(join(child, SA)));
  assert.equal(readFileSync(join(repo, SA, "a.bin"), "utf8"), "x");
  assertClean(child);
});

test("設定ファイルから消えたパスのリンクも、ignore されなくなれば外す", () => {
  const repo = unityRepo({
    gitignore: "/Assets/Movies\n",
    tracked: { ".claude/worktree-shared-assets.json": JSON.stringify({ paths: ["Assets/Movies"] }) },
    local: { "Assets/Movies/m.mp4": "m" },
  });
  gitOk(repo, "checkout", "-q", "-b", "old");
  writeFileUnder(repo, ".gitignore", "/Library/\n");
  gitOk(repo, "rm", "-rq", ".claude");
  gitOk(repo, "commit", "-qam", "drop shared config");
  gitOk(repo, "checkout", "-q", "main");

  const { child } = addWorktree(repo);
  assertShared(child, repo, "Assets/Movies");
  const res = gitOk(child, "checkout", "-q", "old");
  assert.match(res.stderr, /Assets\/Movies はこのブランチで ignore されていないため/);
  assert.ok(!existsSync(join(child, "Assets", "Movies")));
  assert.equal(readFileSync(join(repo, "Assets", "Movies", "m.mp4"), "utf8"), "m");
  assertClean(child);
});

test("本体 worktree の checkout では何もしない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    local: { [`${SA}/a.bin`]: "x" },
  });
  const res = gitOk(repo, "checkout", "-q", "-b", "other");
  assert.doesNotMatch(res.stdout + res.stderr, /unity-shared-assets/);
  assertNotLinked(repo, SA);
  assertClean(repo);
});

test("設定ファイルの paths に書いた ignore 済みディレクトリもリンクし、リポジトリ外を指すものは捨てる", () => {
  const repo = unityRepo({
    gitignore: "/Assets/Movies\n/Assets/Tracked/*\n!/Assets/Tracked/keep.txt\n",
    tracked: {
      ".claude/worktree-shared-assets.json": JSON.stringify({
        paths: ["Assets/Movies/Sub", "Assets/Movies", "Assets/Tracked", "../outside", "Assets/Missing"],
      }),
      "Assets/Tracked/keep.txt": "k",
    },
    local: { "Assets/Movies/m.mp4": "m", "Assets/Movies/Sub/s.mp4": "s", "Assets/Tracked/big.bin": "b" },
  });
  const { child, res } = addWorktree(repo);
  assertShared(child, repo, "Assets/Movies");
  assertNotLinked(child, "Assets/Tracked");
  assert.match(res.stderr, /"\.\.\/outside" は置き場からの相対パスではない/);
  assert.match(res.stderr, /Assets\/Tracked は配下に追跡ファイルが 1 件ある/);
  assert.doesNotMatch(res.stderr, /Assets\/Missing/);
  assertClean(child);
});

test("post-checkout.d のスクリプトが失敗しても worktree add は成功し、後続のスクリプトも走る", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    local: { [`${SA}/a.bin`]: "x" },
    extraHooks: { ".githooks/post-checkout.d/00-fail.mjs": "throw new Error('boom');\n" },
  });
  const { child, res } = addWorktree(repo);
  assert.match(res.stderr, /00-fail\.mjs が失敗しました/);
  assertShared(child, repo, SA);
});

test("worktree remove --force はリンク先（本体の素材）を消さない", () => {
  const repo = unityRepo({
    gitignore: "/Assets/StreamingAssets\n",
    local: { [`${SA}/Video/a.mp4`]: "v" },
  });
  const { child } = addWorktree(repo);
  assertShared(child, repo, SA);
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
  assert.match(withoutDispatcher.stdout, /\.githooks\/post-checkout が無いため/);

  const github = spawnSync(process.execPath, [APPLY, root], { encoding: "utf8" });
  assert.equal(github.status, 0, github.stderr);
  const withDispatcher = spawnSync(process.execPath, [APPLY_UNITY, unity], { encoding: "utf8" });
  assert.equal(withDispatcher.status, 0, withDispatcher.stderr);
  assert.doesNotMatch(withDispatcher.stdout, /\.githooks\/post-checkout が無いため/);
  // setup-github の再適用で post-checkout.d が消えない
  assert.ok(existsSync(join(root, ...SCRIPT_REL.split("/"))));
  assert.equal(readFileSync(join(root, ".githooks", "post-checkout"), "utf8"), readFileSync(DISPATCHER, "utf8"));
});
