// テスト共通ヘルパー（パス定数と一時ディレクトリ生成）。

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSkillVersion } from "../skills/sync-setup/skill-version.mjs";
/* global process */

const here = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = join(here, "..");
export const HOOKS_DIR = join(here, "..", "skills", "setup-github", "templates", "base", "hooks");
export const SYNC_HOOK = join(HOOKS_DIR, "sync-setup-check.mjs");
export const SYNC_PROMPT_HOOK = join(HOOKS_DIR, "sync-setup-prompt.mjs");
export const APPLY = join(here, "..", "skills", "setup-github", "apply.mjs");
export const APPLY_UNITY = join(here, "..", "skills", "setup-unity", "apply.mjs");
export const UNITY_REPRODUCED = join(here, "..", "skills", "setup-unity", "upstream-reproduced");
export const SYNC_RUN = join(here, "..", "skills", "sync-setup", "sync-run.mjs");

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---- 公式 unity プラグインの上流をテスト内で閉じる ----
// setup-unity の apply.mjs は適用のたびに上流を clone し、配る sha を実行マシンの marketplace の
// pin から決める。素のままだと結果が「その時点の上流 HEAD」と「実行マシンの ~/.claude」で変わり、
// marketplace の無い CI と開発機とで別物を検証することになる。
// そこで既定の上流を偽物へ、pin の読み先を空ディレクトリへ差し替える。apply を子プロセスで起こす
// テストは process.env を引き継ぐので、ここで一度設定すれば全テストに効く。上流の構成そのものを
// 変えて確かめるテストは env で上書きする。

// 索引 skill `using-unity` 1 本に全 skill を reference として束ねた構成。トップ階層は上流の
// 実物と同じ名前を全部持たせる（仕分けの漏れを既定のテストで検出するため）。
// rules/AGENTS.md は setup-unity が持つ写しと同じ中身にする（写しとの突き合わせが黙る状態）。
export const UNITY_HOOK_COMMAND = "echo '{\"hookSpecificOutput\":{\"hookEventName\":\"SessionStart\"}}'";
export function writeUnityUpstream(root) {
  const write = (rel, body) => writeFileUnder(root, rel, body);
  write("skills/using-unity/SKILL.md", "---\nname: using-unity\n---\n");
  write("skills/using-unity/references/unity-cli/unity-cli.md", "# unity-cli\n");
  write(
    "hooks/hooks.json",
    JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: "startup|clear|compact", hooks: [{ type: "command", command: UNITY_HOOK_COMMAND }] }],
      },
    })
  );
  write("rules/AGENTS.md", readFileSync(join(UNITY_REPRODUCED, "rules", "AGENTS.md"), "utf8"));
  write("plugin.json", "{}\n");
  write("com.github.copilot/rules/unity.mdc", "x\n");
  for (const m of [".claude-plugin", ".codex-plugin", ".antigravity-plugin"]) write(`${m}/plugin.json`, "{}\n");
  write(".agents/plugins/marketplace.json", "{}\n");
  write(".github/README.md", "x\n");
  write("assets/unity.svg", "<svg/>\n");
  write("scripts/sync-manifests.mts", "x\n");
  write(".gitignore", "dist/\n");
  write("README.md", "# Unity\n");
  write("LICENSE.md", "LICENSE\n");
}

// 個別 skill を並べた構成（hook も rules も持たない）。pin がこちらを指す配備先もある。
export function writeLegacyUnityUpstream(root) {
  const write = (rel, body) => writeFileUnder(root, rel, body);
  write("skills/unity-cli/SKILL.md", "---\nname: unity-cli\n---\n");
  write("skills/ui/SKILL.md", "---\nname: ui\n---\n");
  for (const m of [".claude-plugin", ".codex-plugin", ".antigravity-plugin"]) write(`${m}/plugin.json`, "{}\n");
  write("scripts/sync-manifests.mts", "x\n");
  write(".gitignore", "dist/\n");
  write("LICENSE.md", "LICENSE\n");
}

export function writeFileUnder(root, rel, body) {
  const p = join(root, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body, "utf8");
}

// `build(dir)` で中身を書いて 1 commit した git リポジトリを返す。
export function gitRepo(prefix, build) {
  const repo = tempDir(prefix);
  build(repo);
  for (const a of [["init", "-q", "."], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]]) {
    const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`偽の上流を作れません（git ${a[0]}）: ${r.stderr}`);
  }
  return repo;
}

// 中身を `build(dir)` で入れ替えて commit し、その sha を返す（作業ツリーは全消しして書き直す）。
export function commitTree(repo, build) {
  for (const n of readdirSync(repo)) if (n !== ".git") rmSync(join(repo, n), { recursive: true, force: true });
  build(repo);
  for (const a of [["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "next"]]) {
    const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`偽の上流を更新できません（git ${a[0]}）: ${r.stderr}`);
  }
  return spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
}

process.env.SETUP_UNITY_PLUGIN_REPO ||= gitRepo("unity-upstream-default-", writeUnityUpstream);
process.env.SETUP_UNITY_MARKETPLACES_DIR ||= tempDir("unity-marketplaces-empty-");

// テンプレ追随の判定に使う skill 版（`skills/<skill>/SKILL.md` の frontmatter）。
// テスト側で数字を写すと bump のたびに嘘になるため、必ずここから読む。
export function skillVersion(skillKey) {
  const v = readSkillVersion(PLUGIN_ROOT, skillKey);
  if (!v) throw new Error(`skills/${skillKey}/SKILL.md から version を読めません`);
  return v;
}

// 偽のプラグイン展開先（installPath）。skill 版の判定には SKILL.md が要るため、
// frontmatter だけを持つ SKILL.md を temp へ書く。versions を省くと SKILL.md を置かない
// （プラグインが見つからない状況の挙動を確かめるため）。
export function fakePluginRoot(versions = {}) {
  const root = tempDir("fake-pluginroot-");
  for (const [skill, v] of Object.entries(versions)) {
    mkdirSync(join(root, "skills", skill), { recursive: true });
    writeFileSync(
      join(root, "skills", skill, "SKILL.md"),
      ["---", `name: ${skill}`, `version: ${v}`, "---", "", `# ${skill}`, ""].join("\n"),
      "utf8"
    );
  }
  return root;
}
