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
// StreamingAssets 直下の aa/ は Addressables のビルド出力で、worktree ごとに中身が違うので対象外
// （aa がある・Addressables を入れているときは StreamingAssets 丸ごとではなく、aa 以外のサブディレクトリを張る）。
//
// リンクが git status に出るなら張らずに警告する（dir 専用の ignore パターン `foo/` は symlink に
// 当たらない。junction は git からディレクトリに見えるので当たる）。
// 本体側の `<dir>.meta` が ignore 済みなら子側へ複製する（Unity が別 GUID で作り直さないように）。
//
// 張ったリンクは worktree ごとの git dir に記録し、checkout のたびに今のブランチで条件を満たすか
// 確かめる。満たさなくなっていれば外す（追跡ファイルがあるときは外すと削除に見えるので警告だけ出す）。
//
// どんな失敗でも checkout は止めない（警告を出して exit 0）。Node 標準モジュールのみ。
/* global process, console */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const STREAMING_ASSETS = "Assets/StreamingAssets";
const PROJECT_VERSION = "ProjectSettings/ProjectVersion.txt";
const CONFIG = ".claude/worktree-shared-assets.json";
const BUILD_OUTPUTS = new Set(["aa"]);
const ADDRESSABLES = "com.unity.addressables";
const STATE_FILE = "unity-shared-assets.json";
const TAG = "[unity-shared-assets]";
const isWindows = process.platform === "win32";
const DIR_LINK = isWindows ? "junction" : "dir";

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
    maxBuffer: 256 * 1024 * 1024,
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
const toFs = (root, rel) => join(root, ...rel.split("/"));

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

const isRealDir = (p) => lstatOrNull(p)?.isDirectory() ?? false;
const isLink = (p) => lstatOrNull(p)?.isSymbolicLink() ?? false;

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

/**
 * 子 worktree の状態（今のブランチの追跡ファイルと ignore 判定）。
 * 追跡件数はディレクトリごとに 1 回で数える（checkout のたびに走るので、ディレクトリ数 ×
 * 追跡ファイル数の走査にしない）。
 */
function childState(top) {
  const files = splitZ(gitOut(top, ["ls-files", "-z"]));
  // core.ignorecase（Windows / macOS の既定）では、本体側の綴りと index の綴りが大小で違い得る。
  const ignoreCase = git(top, ["config", "--type=bool", "--get", "core.ignorecase"]).stdout.trim() === "true";
  const key = ignoreCase ? (p) => p.toLowerCase() : (p) => p;
  const trackedCount = new Map();
  for (const f of files) {
    const parts = key(f).split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      trackedCount.set(d, (trackedCount.get(d) ?? 0) + 1);
    }
  }
  return {
    top,
    files,
    tracked: (d) => trackedCount.get(key(d)) ?? 0,
    /**
     * ignore 済みのパスの集合。ディレクトリとして問うときは末尾に `/` を付けて渡す。
     * 途中に symlink を含むパスを渡すと git が拒むので、呼び手はリンクの下を問わない。
     */
    ignored(paths) {
      if (paths.length === 0) return new Set();
      const r = git(top, ["check-ignore", "--stdin", "-z"], paths.join("\0") + "\0");
      if (r.status > 1) throw new Error(`git check-ignore が失敗しました: ${r.stderr.trim()}`);
      return new Set(splitZ(r.stdout));
    },
    /**
     * ignore 済みのファイルのうち、パスを指したパターン（`/` を含む）に当たったもの。
     * `.DS_Store` や `*.tmp` のような名前だけのパターンは、素材を置いている合図にならないので除く。
     */
    ignoredByPathPattern(paths) {
      if (paths.length === 0) return new Set();
      const r = git(top, ["check-ignore", "-v", "--stdin", "-z"], paths.join("\0") + "\0");
      if (r.status > 1) throw new Error(`git check-ignore が失敗しました: ${r.stderr.trim()}`);
      const f = r.stdout.split("\0");
      const out = new Set();
      // -z -v の出力は「source, linenum, pattern, pathname」の 4 つ組
      // `!` で始まるパターン（再包含）に当たったものは ignore されていない
      for (let i = 0; i + 3 < f.length; i += 4) {
        if (f[i + 2].includes("/") && !f[i + 2].startsWith("!")) out.add(f[i + 3]);
      }
      return out;
    },
    status: (rel) => gitOut(top, ["status", "--porcelain", "--", rel]).trim(),
  };
}

/** rel の祖先（自身は含まない）に子 worktree 側のリンクがあるか。 */
function underLink(top, rel) {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) if (isLink(toFs(top, parts.slice(0, i).join("/")))) return true;
  return false;
}

// Assets/StreamingAssets から上から順に見て、共有してよい最上位のディレクトリを集める。
// 共有できないディレクトリは中へ降りる（配下に ignore 済みのサブディレクトリがあり得る）。
// 子側が既にリンクになっている所は問い合わせず、links へ回す（再検査は revalidateLink）。
function streamingAssetsTargets(child, mainRoot, unityRoot) {
  const sa = unityRoot ? `${unityRoot}/${STREAMING_ASSETS}` : STREAMING_ASSETS;
  const targets = [];
  const links = [];
  if (!isRealDir(toFs(mainRoot, sa)) || underLink(child.top, sa)) return { targets, links };
  // まだビルドしていなくても、Addressables を入れていれば aa はいずれ StreamingAssets に出る。
  const manifest = toFs(child.top, unityRoot ? `${unityRoot}/Packages/manifest.json` : "Packages/manifest.json");
  const usesAddressables = existsSync(manifest) && readFileSync(manifest, "utf8").includes(`"${ADDRESSABLES}"`);

  let level = [sa];
  while (level.length > 0) {
    const queried = [];
    for (const d of level) (isLink(toFs(child.top, d)) ? links : queried).push(d);
    const ignored = child.ignored(queried.map((d) => `${d}/`));
    // 追跡ファイルを含むディレクトリは、直下の未追跡ファイルが ignore 済みか（＝混在か）も問う。
    const listing = new Map(queried.map((d) => [d, readdirSync(toFs(mainRoot, d), { withFileTypes: true })]));
    // サブディレクトリの `<名前>.meta` は除く（ディレクトリと一緒に ignore するのが普通の書き方）。
    const looseFiles = queried
      .filter((d) => child.tracked(d) > 0)
      .flatMap((d) => {
        const dirs = new Set(listing.get(d).filter((e) => e.isDirectory()).map((e) => `${e.name}.meta`));
        return listing.get(d).filter((e) => e.isFile() && !dirs.has(e.name)).map((e) => `${d}/${e.name}`);
      });
    const ignoredLoose = child.ignoredByPathPattern(looseFiles);

    const next = [];
    for (const d of queried) {
      const tracked = child.tracked(d);
      // aa を含む StreamingAssets は丸ごとは張らず、aa 以外を中へ降りて探す。
      const holdsBuildOutput =
        d === sa && (usesAddressables || [...BUILD_OUTPUTS].some((n) => isRealDir(toFs(mainRoot, `${d}/${n}`))));
      if (tracked === 0 && ignored.has(`${d}/`)) {
        if (!holdsBuildOutput) {
          targets.push(d);
          continue;
        }
        info(`${d} は Addressables のビルド出力（aa）が入るため丸ごとは張らず、サブディレクトリだけを張ります（直下のファイルは共有しません）`);
      }
      if (tracked > 0 && (ignored.has(`${d}/`) || looseFiles.some((f) => dirname(f) === d && ignoredLoose.has(f)))) {
        warn(`${d} は追跡ファイルと ignore 済みファイルが混在するためリンクしません（追跡 ${tracked} 件）`);
      }
      for (const e of listing.get(d)) {
        if (!e.isDirectory() || (d === sa && BUILD_OUTPUTS.has(e.name.toLowerCase()))) continue;
        next.push(`${d}/${e.name}`);
      }
    }
    level = next;
  }
  return { targets, links };
}

/**
 * 設定ファイルの paths（リポジトリのルートからの相対パスへ直して返す）。設定ファイルは git の
 * ルートと各 Unity プロジェクトの .claude/ に置け、paths はその置き場の親からの相対パス。
 * 置き場の外を指すもの・不正な値は警告して捨てる。
 */
function configuredPaths(top, base) {
  const configRel = base ? `${base}/${CONFIG}` : CONFIG;
  const p = toFs(top, configRel);
  if (!existsSync(p)) return [];
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    warn(`${configRel} を解析できないため無視します: ${e.message}`);
    return [];
  }
  if (!Array.isArray(cfg?.paths)) {
    warn(`${configRel} に paths（文字列の配列）が無いため無視します`);
    return [];
  }
  const out = [];
  for (const raw of cfg.paths) {
    const rel = typeof raw === "string" ? raw.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") : "";
    const segments = rel.split("/");
    if (!rel || /^([A-Za-z]:|\/)/.test(rel) || segments.some((s) => s === "" || s === "." || s === "..")) {
      warn(`${configRel} の paths にある ${JSON.stringify(raw)} は置き場からの相対パスではないため無視します`);
      continue;
    }
    out.push(base ? `${base}/${rel}` : rel);
  }
  return out;
}

function configuredTargets(child, mainRoot, bases) {
  const targets = [];
  const links = [];
  const queried = [];
  for (const d of new Set(bases.flatMap((b) => configuredPaths(child.top, b)))) {
    if (!isRealDir(toFs(mainRoot, d)) || underLink(child.top, d)) continue; // 本体に無い素材は黙って飛ばす
    (isLink(toFs(child.top, d)) ? links : queried).push(d);
  }
  const ignored = child.ignored(queried.map((d) => `${d}/`));
  for (const d of queried) {
    const tracked = child.tracked(d);
    if (tracked === 0 && ignored.has(`${d}/`)) {
      targets.push(d);
      continue;
    }
    const reason = tracked > 0 ? `配下に追跡ファイルが ${tracked} 件ある` : "ignore されていない";
    warn(`設定ファイルの ${d} は${reason}ためリンクしません`);
  }
  return { targets, links };
}

// 本体を指す既存リンクが、今のブランチでも条件を満たすか確かめる。
// 戻り値はリンクが残ったか（記録に残すか）。
function revalidateLink(child, mainRoot, rel) {
  const dst = toFs(child.top, rel);
  if (!isLink(dst)) return false; // 消えた・子側の実体に置き換わった
  let pointsToMain;
  try {
    pointsToMain = samePath(dst, toFs(mainRoot, rel));
  } catch {
    return false; // リンク先が無い（本体側で消えた）。子側の持ち物かもしれないので触らない
  }
  if (!pointsToMain) return false;
  const tracked = child.tracked(rel);
  if (tracked > 0) {
    warn(
      `${rel} は本体へのリンクですが、このブランチは配下にファイルを ${tracked} 件追跡しています。` +
        `リンクを外して \`git checkout -- ${rel}\` で戻してください（checkout がリンク先の本体へ書き込んでいる可能性があります）`
    );
  } else if (child.status(rel)) {
    unlinkSync(dst);
    removeCopiedMeta(child, mainRoot, rel);
    warn(`${rel} はこのブランチで ignore されていないため、本体へのリンクを外しました`);
    return false;
  }
  return true;
}

// linkShared が複製した `<dir>.meta`（本体と同じ中身で未追跡のもの）を消す。
function removeCopiedMeta(child, mainRoot, rel) {
  const meta = `${rel}.meta`;
  const metaDst = toFs(child.top, meta);
  const metaSrc = toFs(mainRoot, meta);
  if (!existsSync(metaDst) || !existsSync(metaSrc) || child.status(meta) === "") return;
  if (readFileSync(metaDst, "utf8") === readFileSync(metaSrc, "utf8")) unlinkSync(metaDst);
}

// 戻り値はリンクを張ったか。
function linkShared(child, mainRoot, rel) {
  const dst = toFs(child.top, rel);
  const src = toFs(mainRoot, rel);
  if (lstatOrNull(dst)) return false; // 既にあるもの（前回のリンク・子側の実体）は触らない
  mkdirSync(dirname(dst), { recursive: true });
  symlinkSync(src, dst, DIR_LINK);

  if (child.status(rel)) {
    unlinkSync(dst);
    warn(
      `${rel} はリンクすると git status に現れるためリンクしませんでした` +
        `（末尾 / 付きの ignore パターンは symlink に当たりません。/${rel} のように / を外すとリンクできます）`
    );
    return false;
  }
  info(`${rel} → ${src}`);

  const meta = `${rel}.meta`;
  const metaDst = toFs(child.top, meta);
  const metaSrc = toFs(mainRoot, meta);
  if (existsSync(metaSrc) && !lstatOrNull(metaDst) && child.ignored([meta]).has(meta)) {
    copyFileSync(metaSrc, metaDst);
  }
  return true;
}

// 張ったリンクの記録。worktree ごとの git dir に置く（作業ツリーにも他の worktree にも見えない）。
function readRecorded(gitDir) {
  try {
    const v = JSON.parse(readFileSync(join(gitDir, STATE_FILE), "utf8")).links;
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeRecorded(gitDir, links) {
  const p = join(gitDir, STATE_FILE);
  if (links.size === 0) {
    if (existsSync(p)) unlinkSync(p);
    return;
  }
  writeFileSync(p, JSON.stringify({ links: [...links].sort() }, null, 2) + "\n", "utf8");
}

/** 祖先が既に対象に入っているパスを落とし、浅い順に並べる（深い方を先に作ると親が実ディレクトリになる）。 */
function topmost(paths) {
  const sorted = [...new Set(paths)].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return sorted.filter((p, i) => !sorted.slice(0, i).some((q) => p.startsWith(`${q}/`)));
}

function main() {
  // 引数は git の post-checkout と同じ（前 HEAD / 新 HEAD / ブランチ checkout なら 1）。
  // ファイル単位の checkout（0）では何もしない。
  if (process.argv[4] === "0") return;

  // --git-dir / --git-common-dir は cwd からの相対で返ることがある（--path-format は Git 2.31 以降）。
  const [top, gitDir, commonDir] = gitOut(process.cwd(), ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"])
    .trim()
    .split(/\r?\n/)
    .map((p) => resolve(process.cwd(), p));
  if (samePath(gitDir, commonDir)) return; // 本体 worktree
  // sparse-checkout の worktree（ツールが使い捨てで作るもの）は展開範囲外へ書かない。
  if (git(top, ["config", "--type=bool", "--get", "core.sparseCheckout"]).stdout.trim() === "true") return;

  const mainRoot = mainWorktreeRoot(top);
  if (!mainRoot || !isRealDir(mainRoot) || samePath(mainRoot, top)) return;

  const child = childState(top);
  const unityRoots = child.files
    .filter((f) => f === PROJECT_VERSION || f.endsWith(`/${PROJECT_VERSION}`))
    .map((f) => f.slice(0, -PROJECT_VERSION.length).replace(/\/$/, ""));

  // 1 か所の失敗（読めないディレクトリなど）で他の Unity プロジェクトや設定まで止めない。
  const scans = [
    ...unityRoots.map((root) => [root || ".", () => streamingAssetsTargets(child, mainRoot, root)]),
    [CONFIG, () => configuredTargets(child, mainRoot, [...new Set(["", ...unityRoots])])],
  ];
  const found = [];
  for (const [label, scan] of scans) {
    try {
      found.push(scan());
    } catch (e) {
      warn(`${label} を調べられませんでした: ${e.message}`);
    }
  }

  // 記録にあるリンクも確かめる（設定から消えたパスのリンクは走査では見つからない）。
  const kept = new Set();
  for (const rel of new Set([...readRecorded(gitDir), ...found.flatMap((f) => f.links)])) {
    try {
      if (revalidateLink(child, mainRoot, rel)) kept.add(rel);
    } catch (e) {
      kept.add(rel);
      warn(`${rel} のリンクを確かめられませんでした: ${e.message}`);
    }
  }
  for (const rel of topmost(found.flatMap((f) => f.targets))) {
    try {
      if (linkShared(child, mainRoot, rel)) kept.add(rel);
    } catch (e) {
      warn(`${rel} をリンクできませんでした: ${e.message}`);
    }
  }
  writeRecorded(gitDir, kept);
}

try {
  main();
} catch (e) {
  warn(`処理を中断しました（checkout は完了しています）: ${e.message}`);
}
process.exit(0);
