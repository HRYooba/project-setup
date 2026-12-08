// テスト共通ヘルパー（パス定数と一時ディレクトリ生成）。

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
export const SYNC_RUN = join(here, "..", "skills", "sync-setup", "sync-run.mjs");

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---- 公式 unity プラグインの上流をテスト内で閉じる ----
// setup-unity の apply.mjs は適用のたびに上流を clone し、配る sha を実行マシンの marketplace の
// pin から決める。素のままだと結果が「その時点の上流 HEAD」と「実行マシンの ~/.claude」で変わり、
// marketplace の無い CI と開発機とで別物を検証することになる。
// そこで既定の上流を偽物（再編前の素朴な構成: skills/unity-cli と LICENSE.md）へ、pin の読み先を
// 空ディレクトリへ差し替える。apply を子プロセスで起こすテストは process.env を引き継ぐので、
// ここで一度設定すれば全テストに効く。上流の構成そのものを変えて確かめるテストは env で上書きする。
function fakeUnityUpstream() {
  const repo = tempDir("unity-upstream-default-");
  const write = (rel, body) => {
    const p = join(repo, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, "utf8");
  };
  write("skills/unity-cli/SKILL.md", "---\nname: unity-cli\n---\n");
  write("LICENSE.md", "LICENSE\n");
  for (const a of [["init", "-q", "."], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]]) {
    const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`偽の unity 上流を作れません（git ${a[0]}）: ${r.stderr}`);
  }
  return repo;
}
process.env.SETUP_UNITY_PLUGIN_REPO ||= fakeUnityUpstream();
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
