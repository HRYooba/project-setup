// 子 worktree へ、本体 worktree にしか無い Unity のローカル素材フォルダをリンクする post-checkout 処理。
// setup-unity が配布し、setup-github の .githooks/post-checkout が post-checkout.d/ から呼ぶ。
//
// リンクするのは次をすべて満たすディレクトリ:
//   - 各 Unity プロジェクト（ProjectSettings/ProjectVersion.txt を追跡しているディレクトリ）の
//     Assets/StreamingAssets 自体か、その配下で条件を満たす最上位のディレクトリ。
//     加えて .claude/worktree-shared-assets.json の paths に書かれたディレクトリ（任意）
//   - 本体 worktree に実ディレクトリがある
//   - ignore 済みで、配下に追跡ファイルが 1 つも無い（追跡ファイルがあると子側の checkout と食い合う）
//   - 子 worktree 側に同名のファイル・ディレクトリ・リンクが無い（既存は上書きしない）
// Windows は junction（管理者権限が要らない）、それ以外は symlink。
//
// リンク自体が git status に出るなら（dir 専用パターン `foo/` は symlink に当たらない）、
// 共通 git dir の info/exclude へそのパスを足す。それでも消えなければリンクを外して警告する。
// 本体側の `<dir>.meta` が ignore 済みなら子側へ複製する（Unity が別 GUID で作り直さないように）。
//
// どんな失敗でも checkout は止めない（警告を出して exit 0）。Node 標準モジュールのみ。
/* global process, console */

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

const STREAMING_ASSETS = "Assets/StreamingAssets";
const PROJECT_VERSION = "ProjectSettings/ProjectVersion.txt";
const CONFIG = ".claude/worktree-shared-assets.json";
const TAG = "[unity-shared-assets]";
const isWindows = process.platform === "win32";

// hook は GIT_DIR などを継承することがある。対象の worktree は -C で明示するので外す。
const gitEnv = { ...process.env };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete gitEnv[k];

const info = (msg) => console.log(`${TAG} ${msg}`);
const warn = (msg) => console.error(`${TAG} 警告: ${msg}`);

function git(cwd, args, input) {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv,
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return r;
}

function gitOut(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} が失敗しました: ${r.stderr.trim()}`);
  return r.stdout;
}

const splitZ = (s) => s.split("\0").filter(Boolean);

function lexists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isRealDir(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function samePath(a, b) {
  const na = realpathSync.native(a);
  const nb = realpathSync.native(b);
  return isWindows ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

// 本体 worktree のルート。`git worktree list` の先頭が本体で、bare なら本体の作業ツリーは無い。
function mainWorktreeRoot(top) {
  const lines = gitOut(top, ["worktree", "list", "--porcelain"]).split(/\r?\n/);
  const end = lines.indexOf("");
  const first = lines.slice(0, end < 0 ? lines.length : end);
  if (first.includes("bare")) return null;
  const head = first.find((l) => l.startsWith("worktree "));
  return head ? head.slice("worktree ".length) : null;
}

/** ignore 済みのパスの集合。ディレクトリとして問うときは末尾に `/` を付けて渡す。 */
function ignoredSet(top, paths) {
  if (paths.length === 0) return new Set();
  const r = git(top, ["check-ignore", "--stdin", "-z"], paths.join("\0") + "\0");
  if (r.status > 1) throw new Error(`git check-ignore が失敗しました: ${r.stderr.trim()}`);
  return new Set(splitZ(r.stdout));
}

/** dir 配下の追跡ファイル。末尾 `/` を付けて問うので兄弟の `<dir>.meta` は含まない。 */
function trackedUnder(top, dir) {
  return splitZ(gitOut(top, ["ls-files", "-z", "--", `${dir}/`]));
}

// 共有してよいか（本体に実体あり・ignore 済み・配下の追跡 0 件）。子側の有無は linkShared が見る。
function shareable(mainRoot, rel, ignored, tracked) {
  return isRealDir(join(mainRoot, rel)) && ignored.has(`${rel}/`) && tracked.length === 0;
}

// Assets/StreamingAssets から上から順に見て、共有してよい最上位のディレクトリを集める。
// 共有できないディレクトリは中へ降りる（配下に ignore 済みのサブディレクトリがあり得る）。
function streamingAssetsTargets(top, mainRoot, unityRoot) {
  const sa = unityRoot ? `${unityRoot}/${STREAMING_ASSETS}` : STREAMING_ASSETS;
  if (!isRealDir(join(mainRoot, sa))) return [];
  const trackedAll = trackedUnder(top, sa);
  const trackedIn = (d) => trackedAll.filter((t) => t.startsWith(`${d}/`));

  const targets = [];
  let level = [sa];
  while (level.length > 0) {
    const listing = new Map(level.map((d) => [d, readdirSync(join(mainRoot, d), { withFileTypes: true })]));
    // 追跡ファイルを含むディレクトリは、直下の未追跡ファイルが ignore 済みか（＝混在か）も問う。
    const looseFiles = [];
    for (const d of level) {
      const tracked = new Set(trackedIn(d));
      if (tracked.size === 0) continue;
      for (const e of listing.get(d)) {
        const p = `${d}/${e.name}`;
        if (e.isFile() && !tracked.has(p)) looseFiles.push(p);
      }
    }
    const ignored = ignoredSet(top, [...level.map((d) => `${d}/`), ...looseFiles]);

    const next = [];
    for (const d of level) {
      const tracked = trackedIn(d);
      if (shareable(mainRoot, d, ignored, tracked)) {
        targets.push(d);
        continue;
      }
      if (tracked.length > 0 && (ignored.has(`${d}/`) || looseFiles.some((f) => dirname(f) === d && ignored.has(f)))) {
        warn(`${d} は追跡ファイルと ignore 済みファイルが混在するためリンクしません（追跡 ${tracked.length} 件）`);
      }
      for (const e of listing.get(d)) if (e.isDirectory()) next.push(`${d}/${e.name}`);
    }
    level = next;
  }
  return targets;
}

/** 設定ファイルの paths。リポジトリ外を指すもの・不正な値は警告して捨てる。 */
function configuredPaths(top) {
  const p = join(top, ...CONFIG.split("/"));
  if (!existsSync(p)) return [];
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    warn(`${CONFIG} を解析できないため無視します: ${e.message}`);
    return [];
  }
  if (!Array.isArray(cfg?.paths)) {
    warn(`${CONFIG} に paths（文字列の配列）が無いため無視します`);
    return [];
  }
  const out = [];
  for (const raw of cfg.paths) {
    const rel = typeof raw === "string" ? raw.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") : "";
    const segments = rel.split("/");
    if (!rel || /^([A-Za-z]:|\/)/.test(rel) || segments.some((s) => s === "" || s === "." || s === "..")) {
      warn(`${CONFIG} の paths にある ${JSON.stringify(raw)} はリポジトリ内の相対パスではないため無視します`);
      continue;
    }
    out.push(rel);
  }
  return out;
}

function configuredTargets(top, mainRoot) {
  const paths = configuredPaths(top);
  const ignored = ignoredSet(top, paths.map((d) => `${d}/`));
  const targets = [];
  for (const d of paths) {
    const tracked = trackedUnder(top, d);
    if (shareable(mainRoot, d, ignored, tracked)) {
      targets.push(d);
      continue;
    }
    if (!isRealDir(join(mainRoot, d))) continue; // 本体側に無いものは黙って飛ばす（任意の素材）
    const reason = tracked.length > 0 ? `配下に追跡ファイルが ${tracked.length} 件ある` : "ignore されていない";
    warn(`${CONFIG} の ${d} は${reason}ためリンクしません`);
  }
  return targets;
}

const statusOf = (top, rel) => gitOut(top, ["status", "--porcelain", "--", rel]).trim();

function addExclude(commonDir, rel) {
  const p = join(commonDir, "info", "exclude");
  const line = `/${rel}`;
  const body = existsSync(p) ? readFileSync(p, "utf8") : "";
  if (body.split(/\r?\n/).includes(line)) return;
  mkdirSync(dirname(p), { recursive: true });
  const sep = body === "" || body.endsWith("\n") ? "" : "\n";
  appendFileSync(p, `${sep}${line}\n`, "utf8");
}

function linkShared(top, mainRoot, commonDir, rel) {
  const dst = join(top, ...rel.split("/"));
  const src = join(mainRoot, ...rel.split("/"));
  if (lexists(dst)) return; // 既にあるもの（前回のリンク・子側の実体）は触らない
  mkdirSync(dirname(dst), { recursive: true });
  symlinkSync(src, dst, isWindows ? "junction" : "dir");

  // dir 専用の ignore パターン（`foo/`）は symlink に当たらず、リンクが未追跡として見える。
  if (statusOf(top, rel)) addExclude(commonDir, rel);
  if (statusOf(top, rel)) {
    unlinkSync(dst);
    warn(`${rel} はリンクすると git status に現れるため外しました`);
    return;
  }
  info(`${rel} → ${src}`);

  const meta = `${rel}.meta`;
  const metaDst = join(top, ...meta.split("/"));
  const metaSrc = join(mainRoot, ...meta.split("/"));
  if (existsSync(metaSrc) && !lexists(metaDst) && ignoredSet(top, [meta]).has(meta)) {
    copyFileSync(metaSrc, metaDst);
  }
}

function main() {
  // 引数は git の post-checkout と同じ（前 HEAD / 新 HEAD / ブランチ checkout なら 1）。
  // ファイル単位の checkout（0）では何もしない。
  if (process.argv[4] === "0") return;

  const [top, gitDir, commonDir] = gitOut(process.cwd(), [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ])
    .trim()
    .split(/\r?\n/);
  if (samePath(gitDir, commonDir)) return; // 本体 worktree
  // sparse-checkout の worktree（ツールが使い捨てで作るもの）は展開範囲外へ書かない。
  if (git(top, ["config", "--type=bool", "--get", "core.sparseCheckout"]).stdout.trim() === "true") return;

  const mainRoot = mainWorktreeRoot(top);
  if (!mainRoot || !isRealDir(mainRoot) || samePath(mainRoot, top)) return;

  const unityRoots = splitZ(gitOut(top, ["ls-files", "-z", "--", `:(glob)**/${PROJECT_VERSION}`])).map((p) =>
    p.slice(0, -PROJECT_VERSION.length).replace(/\/$/, "")
  );
  const targets = new Set();
  for (const root of unityRoots) for (const d of streamingAssetsTargets(top, mainRoot, root)) targets.add(d);
  for (const d of configuredTargets(top, mainRoot)) targets.add(d);

  for (const rel of targets) {
    try {
      linkShared(top, mainRoot, commonDir, rel);
    } catch (e) {
      warn(`${rel} をリンクできませんでした: ${e.message}`);
    }
  }
}

try {
  main();
} catch (e) {
  warn(`処理を中断しました（checkout は完了しています）: ${e.message}`);
}
process.exit(0);
