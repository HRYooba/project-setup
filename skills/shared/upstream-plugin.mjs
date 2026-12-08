// 上流の Claude プラグイン（skills / commands / agents）を、プラグイン機構を通さず配備先の
// `.claude/` へ直接置く。setup-unity（公式 unity プラグイン）が使う。
//
// プラグインとして入れると、実体は宣言したプロジェクトではなく `~/.claude/plugins/cache/` へ
// コピーされ、そこから読まれる。配備先のリポジトリに置いても同じで、キャッシュを経由しない
// 経路が無い。個人マシンへ実体を残さず、リポジトリの現物をそのまま読ませるには直置きしかない。
//
// **project-setup 側にコピーを持たない。** テンプレートへ写すと上流の更新がこちらの手作業でしか
// 届かなくなる。適用のたびに上流を clone し、配った sha と名前を状態ファイルへ記録する。
// 記録との食い違いだけが入れ直しの条件になる。

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
/* global console */

// 上流トップ階層の仕分け。プラグインローダーは**ディレクトリ名の規約**で構成要素を拾う
// （plugin.json に宣言は要らない）。よってここも名前で振り分ける。
//   copyDirs    … 配るもの。`.claude/<kind>/` へ各エントリを丸ごと（references/ などごと）写す。
//                 値は「これを持つディレクトリだけを配る」marker（null なら全エントリ）
//   inert       … 配備先では何もしないもの（manifest・リポジトリの開発用ファイルなど）
//   hooks       … `hooks/hooks.json` を読んで返す（登録は registerPluginHooks）。プラグイン外では
//                 `${CLAUDE_PLUGIN_ROOT}` が解決されないので、それを参照する hook は unsupported に回す
//   unsupported … 直置きでは**再現できない**構成要素（MCP は .mcp.json の登録と実体の置き場が
//                 プラグイン前提）。配らずに名指しで報告する
//   reproduced  … 直置きでは配らないが、呼び手が別の手段（同じ文面を運ぶ hook など）で中身を
//                 再現した構成要素。呼び手が再現の元にした内容の写し（snapshot）と一致する間だけ
//                 黙る。上流が中身を変えたら、再現側が古くなっているので名指しで報告する
// **どれにも無い名前が上流に現れたら unknown として報告する。** 黙って無視すると、上流が
// 構成要素を足した更新が「入ったつもりで入っていない」状態のまま誰にも気づかれない。
export const DEFAULT_COPY_DIRS = { skills: "SKILL.md", commands: null, agents: null };
export const DEFAULT_UNSUPPORTED = [".mcp.json"];

/**
 * @param {object} o
 * @param {string} o.repo           clone 元
 * @param {string|null} o.ref       配る sha / tag。null なら上流 HEAD
 * @param {{ missing: string, failed: (ref: string) => string }} o.refNotes
 *                                  ref が無い／取得できないときに状態文言の末尾へ付ける注記
 * @param {boolean} [o.requireRef]  ref を取得できなければ HEAD へ倒さず見送る
 * @param {string} o.claudeDir      配備先の .claude
 * @param {object} [o.recorded]     前回の記録（{ sha, placed }）
 * @param {(rel: string) => boolean} o.isOwn  自前の配布物か（相対パス `skills/x/SKILL.md` など）
 * @param {string[]} o.inert
 * @param {string} [o.reproducedFrom] 再現済み構成要素の写しを置いたディレクトリ。直下の各エントリ名が
 *                                  上流トップ階層の名前に対応する（無ければ再現済みのものは無い）
 * @param {string} o.licenseName    LICENSE.md を `.claude/skills/` に置くときの名前
 * @param {string} o.tmpPrefix
 */
export function vendorUpstreamPlugin({
  repo,
  ref,
  refNotes,
  claudeDir,
  recorded,
  isOwn,
  inert,
  copyDirs = DEFAULT_COPY_DIRS,
  unsupported: unsupportedNames = DEFAULT_UNSUPPORTED,
  reproducedFrom,
  licenseName,
  tmpPrefix,
  requireRef = false,
}) {
  // 前回の記録は配備先リポジトリにコミットされたファイルなので、削除対象の名前として信用しない。
  // 配る種別に限り、名前は単一のパス要素だけを受ける（`..` や区切りを含む名前で .claude の外を消させない）。
  const rawPlaced = recorded?.placed && typeof recorded.placed === "object" ? recorded.placed : {};
  const prevPlaced = Object.fromEntries(Object.entries(rawPlaced).filter(([kind]) => kind in copyDirs));
  const isPlainName = (n) => n !== "" && n !== "." && n !== ".." && !/[\\/:]/.test(n);
  const prevOf = (kind) =>
    Array.isArray(prevPlaced[kind]) ? prevPlaced[kind].map(String).filter(isPlainName) : [];
  // hooks: undefined は「上流を読めていない」。null（上流に hook が無い）と区別し、登録を触らせない。
  const skip = (state) => ({
    state,
    record: recorded,
    hooks: undefined,
    unsupported: [],
    unknown: [],
    collided: [],
    reproduced: [],
    outdated: [],
  });
  const reproducedNames = reproducedFrom && existsSync(reproducedFrom) ? readdirSync(reproducedFrom) : [];
  const reproducedSet = new Set(reproducedNames);
  const inertSet = new Set(inert);
  const unsupportedSet = new Set(unsupportedNames);

  const tmp = mkdtempSync(join(tmpdir(), tmpPrefix));
  try {
    const clone = spawnSync("git", ["clone", "--depth", "1", "--quiet", repo, tmp], {
      encoding: "utf8",
      timeout: 180000,
    });
    if (clone.error) {
      return skip(
        clone.error.code === "ENOENT" ? "見送りました（git がありません）" : `見送りました（${clone.error.message}）`
      );
    }
    if (clone.status !== 0) {
      const msg = (clone.stderr || clone.stdout || "").trim().split(/\r?\n/).pop() ?? "";
      return skip(`見送りました（clone 失敗 exit ${clone.status}${msg ? `: ${msg}` : ""}）`);
    }

    // 指定の ref へ移す。--depth 1 の clone には HEAD しか無いので個別に fetch する。
    // 失敗したら HEAD のまま続ける（配置は決定的に完了させる）。ただし HEAD が正式版でない上流
    // （release tag だけを配るもの）は requireRef で見送らせ、前回の記録を残す。
    let refNote = ref ? "" : refNotes.missing;
    if (ref) {
      const moved =
        spawnSync("git", ["-C", tmp, "fetch", "--depth", "1", "origin", ref], { encoding: "utf8", timeout: 180000 })
          .status === 0 &&
        spawnSync("git", ["-C", tmp, "checkout", "--quiet", "FETCH_HEAD"], { encoding: "utf8", timeout: 60000 })
          .status === 0;
      if (!moved) {
        if (requireRef) return skip(`見送りました（${ref} を取得できません）`);
        refNote = refNotes.failed(ref);
      }
    }

    const head = spawnSync("git", ["-C", tmp, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 30000 });
    const sha = head.status === 0 ? (head.stdout ?? "").trim() : null;
    if (!sha) return skip("見送りました（sha を読めませんでした）");

    const top = readdirSync(tmp);
    const reproduced = top.filter((n) => reproducedSet.has(n)).sort();
    const outdated = reproduced
      .map((n) => ({ name: n, diffs: diffTrees(join(reproducedFrom, n), join(tmp, n), n) }))
      .filter((r) => r.diffs.length);
    const pluginHooks = top.includes("hooks") && !reproducedSet.has("hooks") ? readPluginHooks(join(tmp, "hooks")) : null;
    const hooks = pluginHooks?.config ?? null;
    const unsupported = top.filter((n) => !reproducedSet.has(n) && unsupportedSet.has(n));
    if (pluginHooks?.reason) unsupported.push(`hooks（${pluginHooks.reason}）`);
    unsupported.sort();
    const unknown = top
      .filter(
        (n) => n !== "hooks" && !reproducedSet.has(n) && !inertSet.has(n) && !unsupportedSet.has(n) && !(n in copyDirs)
      )
      .sort();

    // **自前の配布物と名前がぶつかったら上流を配らない。** 黙って潰すと別物へ差し替わる。
    // どちらを採るかは人の判断なので、触らずに名指しで報告する。
    const collided = [];
    const wanted = {};
    for (const [kind, marker] of Object.entries(copyDirs)) {
      const src = join(tmp, kind);
      if (!existsSync(src) || !statSync(src).isDirectory()) continue;
      const names = [];
      for (const n of readdirSync(src).sort()) {
        if (marker && !existsSync(join(src, n, marker))) continue;
        if (isOwn(`${kind}/${n}`) || isOwn(`${kind}/${n}/${marker ?? "SKILL.md"}`)) {
          collided.push(`${kind}/${n}`);
          continue;
        }
        names.push(n);
      }
      if (names.length) wanted[kind] = names;
    }
    if (!wanted.skills) {
      return skip("見送りました（上流に配れる skills/ がありません。構成が変わった可能性があります）");
    }

    const counts = Object.entries(wanted).map(([kind, n]) => `${n.length} ${kind}`);
    const unchanged =
      recorded?.sha === sha &&
      Object.keys(wanted).length === Object.keys(prevPlaced).length &&
      Object.entries(wanted).every(([kind, names]) => {
        const prev = prevOf(kind);
        return prev.length === names.length && prev.every((n) => names.includes(n) && existsSync(join(claudeDir, kind, n)));
      });
    if (unchanged) {
      return {
        state: `導入済み（${counts.join(" / ")} / ${sha.slice(0, 7)} と一致）${refNote}`,
        record: { sha, placed: wanted },
        hooks,
        unsupported,
        unknown,
        collided,
        reproduced,
        outdated,
      };
    }

    for (const [kind, names] of Object.entries(wanted)) {
      const dstDir = join(claudeDir, kind);
      mkdirSync(dstDir, { recursive: true });
      for (const n of names) {
        const dst = join(dstDir, n);
        rmSync(dst, { recursive: true, force: true });
        cpSync(join(tmp, kind, n), dst, { recursive: true });
      }
    }
    // 再配布にはライセンス表記が付いて回る。配った skill と同じ場所に置く。
    const licenseSrc = join(tmp, "LICENSE.md");
    if (existsSync(licenseSrc)) cpSync(licenseSrc, join(claudeDir, "skills", licenseName));

    // 上流から消えたものを配備先からも消す。**前回配った記録にあるものだけ**を対象にする
    // （自前の配布物は別経路なので触ってはいけない）。
    const dropped = [];
    for (const kind of new Set([...Object.keys(prevPlaced), ...Object.keys(wanted)])) {
      const names = wanted[kind] ?? [];
      for (const n of prevOf(kind)) {
        if (names.includes(n)) continue;
        const p = join(claudeDir, kind, n);
        if (!existsSync(p)) continue;
        try {
          rmSync(p, { recursive: true });
          dropped.push(`${kind}/${n}`);
        } catch (e) {
          console.log(`注意: 上流から消えた配布物を削除できませんでした（手で消してください）: .claude/${kind}/${n} — ${e.message}`);
        }
      }
    }

    const prefix = recorded?.sha
      ? `入れ直しました（記録 ${String(recorded.sha).slice(0, 7)} → ${sha.slice(0, 7)}）`
      : `導入しました（${sha.slice(0, 7)}）`;
    const suffix = dropped.length ? `。上流から消えた ${dropped.length} 件を削除: ${dropped.join(" ")}` : "";
    return {
      state: `${prefix}: ${counts.join(" / ")}${suffix}${refNote}`,
      record: { sha, placed: wanted },
      hooks,
      unsupported,
      unknown,
      collided,
      reproduced,
      outdated,
    };
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // 一時ディレクトリが残るだけなので握りつぶす
    }
  }
}

// 上流の hooks/ を読む。登録できるなら { config: { <event>: group[] } }、できなければ { reason }。
// hooks.json 以外のファイル（hook が呼ぶスクリプト）は ${CLAUDE_PLUGIN_ROOT} 経由でしか参照できず、
// 置き場の対応が取れないので、hooks.json がそれを参照していれば登録しない。
function readPluginHooks(dir) {
  const file = join(dir, "hooks.json");
  if (!existsSync(file)) return { reason: "hooks.json がありません" };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return { reason: "hooks.json を解析できません" };
  }
  const config = parsed?.hooks;
  if (!config || typeof config !== "object" || Array.isArray(config)) return { reason: "hooks.json に hooks がありません" };
  if (JSON.stringify(config).includes("CLAUDE_PLUGIN_ROOT")) {
    return { reason: "${CLAUDE_PLUGIN_ROOT} を参照しています" };
  }
  for (const groups of Object.values(config)) {
    if (!Array.isArray(groups) || !groups.every((g) => Array.isArray(g?.hooks))) {
      return { reason: "hooks.json の形が想定と違います" };
    }
  }
  return { config };
}

// 上流プラグインの hook を配備先の `.claude/settings.json` へ登録する。
//
// 自分が入れた handler は `registered`（{ event, matcher, handler } の配列）として呼び手が記録し、
// 次回は今回要らなくなったものだけを外し、足りないものを足す。他人の hook（setup-github の hook や配備先の
// 独自 hook）には触れない。上流から消えた hook は記録から外れて登録も消える。
//
// @param {object|null|undefined} config  readPluginHooks の config。undefined なら上流を読めていないので触らない
// @param {unknown} prevRegistered       前回の記録
// @returns {{ state: string, registered: object[] }}
export function registerPluginHooks(claudeDir, config, prevRegistered) {
  const prev = Array.isArray(prevRegistered)
    ? prevRegistered.filter((r) => typeof r?.event === "string" && r.handler && typeof r.handler === "object")
    : [];
  if (config === undefined) return { state: "見送りました（上流を読めていません）", registered: prev };
  const wanted = [];
  for (const [event, groups] of Object.entries(config ?? {})) {
    for (const g of groups) {
      for (const handler of g.hooks) wanted.push({ event, ...(g.matcher !== undefined && { matcher: g.matcher }), handler });
    }
  }
  if (wanted.length === 0 && prev.length === 0) return { state: "対象なし", registered: [] };

  const p = join(claudeDir, "settings.json");
  let obj = {};
  if (existsSync(p)) {
    try {
      obj = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return { state: "見送りました（settings.json が不正な JSON です）", registered: prev };
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      return { state: "見送りました（settings.json のトップレベルがオブジェクトではありません）", registered: prev };
    }
  }
  if (obj.hooks !== undefined && (typeof obj.hooks !== "object" || obj.hooks === null || Array.isArray(obj.hooks))) {
    return { state: "見送りました（settings.json の hooks がオブジェクトではありません）", registered: prev };
  }
  const before = JSON.stringify(obj.hooks ?? {});
  const hooks = JSON.parse(before);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const isWanted = (r) => wanted.some((w) => w.event === r.event && w.matcher === r.matcher && same(w.handler, r.handler));
  const present = (r) =>
    (Array.isArray(hooks[r.event]) ? hooks[r.event] : []).some(
      (g) => Array.isArray(g?.hooks) && g.matcher === r.matcher && g.hooks.some((h) => same(h, r.handler))
    );

  // 前回入れて今回は要らない handler を外す（matcher も一致するグループからだけ）。
  // 今回も要るものは置いた位置のまま残す（並びが動くと同期のたびに差分が出る）。
  for (const r of prev.filter((r) => !isWanted(r))) {
    const groups = hooks[r.event];
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!Array.isArray(g?.hooks) || g.matcher !== r.matcher) continue;
      g.hooks = g.hooks.filter((h) => !same(h, r.handler));
    }
    hooks[r.event] = groups.filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    if (hooks[r.event].length === 0) delete hooks[r.event];
  }
  // 無いものだけを上流のグループ単位で足す（同一の handler が既にあれば二重に入れない）。
  for (const [event, groups] of Object.entries(config ?? {})) {
    for (const g of groups) {
      const missing = g.hooks.filter((handler) => !present({ event, matcher: g.matcher, handler }));
      if (!missing.length) continue;
      hooks[event] ??= [];
      hooks[event].push({ ...(g.matcher !== undefined && { matcher: g.matcher }), hooks: missing });
    }
  }

  const after = JSON.stringify(hooks);
  if (after !== before) {
    if (Object.keys(hooks).length) obj.hooks = hooks;
    else delete obj.hooks;
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
  }
  const events = [...new Set(wanted.map((w) => w.event))].join(" ");
  const state =
    after === before
      ? `登録済み（${wanted.length} 件: ${events}）`
      : wanted.length
        ? `登録しました（${wanted.length} 件: ${events}）`
        : `上流から消えた ${prev.length} 件を外しました`;
  return { state, registered: wanted };
}

// 写し（expected）と上流（actual）の木を比べ、食い違うファイルを `<rel>（変更|追加|削除）` で返す。
// 改行コードの差は無視する（写しは配布リポジトリ側の .gitattributes で LF に揃う）。
function diffTrees(expected, actual, label) {
  const want = readTree(expected, label);
  const got = readTree(actual, label);
  const diffs = [];
  for (const [rel, body] of got) {
    if (!want.has(rel)) diffs.push(`${rel}（追加）`);
    else if (want.get(rel) !== body) diffs.push(`${rel}（変更）`);
  }
  for (const rel of want.keys()) if (!got.has(rel)) diffs.push(`${rel}（削除）`);
  return diffs.sort();
}

// `root` 配下（ファイル単体も可）を `<label>/<相対パス>` → 改行を LF に揃えた中身 の Map にする。
function readTree(root, label) {
  const out = new Map();
  if (!existsSync(root)) return out;
  const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  if (!statSync(root).isDirectory()) return out.set(label, read(root));
  const walk = (dir) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.set([label, ...relative(root, p).split(sep)].join("/"), read(p));
    }
  };
  walk(root);
  return out;
}

// プラグインとして入っている同名 skill を伏せる。
//
// 直置きした skill と同じものをマーケットプレース経由で user スコープに入れているマシンでは、
// `<namespace>:<name>` へ名前空間化された同じ skill が並んで**両方**モデルへ提示され、
// どちらを引くかは決まっていない。`.claude/settings.json` の skillOverrides で名指しで伏せる。
//
// 伏せる名前は**配った skill から導出する**ので、上流の増減に自動で追随する。
// **既に値があるなら上書きしない**（"on" の明示は重複を承知した配備先の意思）。
// **上流から消えた skill の "off" は取り下げる**（値が "off" のものだけ）。
export function disablePluginSkills(claudeDir, namespaces, names, prevNames) {
  const wanted = [...new Set(names)].sort();
  const stale = prevNames.filter((n) => !wanted.includes(n));
  if (wanted.length === 0 && stale.length === 0) return "対象なし";
  const keysOf = (list) => namespaces.flatMap((ns) => list.map((n) => `${ns}:${n}`));
  const p = join(claudeDir, "settings.json");
  let obj = {};
  if (existsSync(p)) {
    try {
      obj = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return "見送りました（settings.json が不正な JSON です。手で直してから再実行してください）";
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      return "見送りました（settings.json のトップレベルがオブジェクトではありません）";
    }
  }
  const overrides = obj.skillOverrides;
  if (overrides !== undefined && (typeof overrides !== "object" || overrides === null || Array.isArray(overrides))) {
    return "見送りました（settings.json の skillOverrides がオブジェクトではありません）";
  }
  const next = { ...(overrides ?? {}) };
  const added = [];
  const kept = [];
  const pruned = [];
  for (const key of keysOf(stale)) {
    if (next[key] !== "off") continue;
    delete next[key];
    pruned.push(key);
  }
  const wantedKeys = keysOf(wanted);
  for (const key of wantedKeys) {
    const current = next[key];
    if (typeof current === "string") {
      if (current !== "off") kept.push(`${key}: ${current}`);
      continue;
    }
    next[key] = "off";
    added.push(key);
  }
  if (added.length || pruned.length) {
    obj.skillOverrides = next;
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
  }
  const parts = [];
  parts.push(added.length ? `${added.length} 件を off にしました` : `変更なし（${wantedKeys.length} 件は設定済み）`);
  if (pruned.length) parts.push(`上流から消えた ${pruned.length} 件の off を取り下げ: ${pruned.join(" ")}`);
  if (kept.length) parts.push(`触っていません: ${kept.join(" / ")}（配備先の意思とみなします）`);
  return parts.join("。");
}

// vendorUpstreamPlugin の結果のうち、上流の構成変化を示す警告を出す。
// `owner` は対応を取る側の skill 名（文言に出す）。
export function printUpstreamWarnings(result, owner) {
  if (result.unsupported?.length) {
    console.log(`警告: 上流に直置きでは再現できない構成要素があります（配っていません）: ${result.unsupported.join(" ")}`);
    console.log(
      "  ${CLAUDE_PLUGIN_ROOT} はプラグイン外で解決されず、MCP は登録と実体の置き場がプラグイン前提です。" +
        `プラグインとして入れるか、${owner} 側で明示的に対応するか決めてください。`
    );
  }
  if (result.outdated?.length) {
    const list = result.outdated.map((r) => r.diffs.join(" ")).join(" ");
    console.log(`警告: 上流の構成要素が ${owner} の再現元の写しから変わりました（再現側が古い可能性があります）: ${list}`);
    console.log(`  上流の新しい中身を読み、${owner} 側の再現と写しを更新してください。`);
  }
  if (result.unknown?.length) {
    console.log(`警告: 上流に扱いを決めていない要素があります（配っていません）: ${result.unknown.join(" ")}`);
    console.log(`  ${owner} の上流の仕分け（配る / 何もしない / 再現できない）に足してください。`);
  }
}

export function printCollisionWarning(result, owner) {
  if (!result.collided?.length) return;
  console.log(`警告: 上流の配布物が ${owner} 自前のものと同名です（上流側を配っていません）: ${result.collided.join(" ")}`);
  console.log(`  どちらを採るかは人の判断です。上流を採るなら ${owner} 側の配布をやめてください。`);
}
