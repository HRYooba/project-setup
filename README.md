# project-setup

Claude Code 用のプロジェクト初期セットアップ plugin。次の skill を提供する。

| skill | 内容 |
|:------|:-----|
| `setup-github` | GitHub 開発フロー一式を導入する。ブランチ保護（pre-push。既定 ON・質問で外せる）、PR 前レビュー運用（`/code-review` + `/security-review` のソフト指示）、git 運用規約（Git Flow / Conventional Commits）、create-issue skill。任意で Copilot PR 自動レビュー（自動アサイン / watch-pr / resolve-pr）と AGENTS.md 自動生成 |
| `setup-unity` | Unity 開発規約一式を導入する。rules（Unity 操作 / フォルダ構成 / Hierarchy / アセット命名 / コーディング規約 / テスト）、skills（lint-unity）、agents（unity-linter）、テスト設計・実装ガイド（references）。Unity 操作は **Unity CLI** 固定。コーディング規約を機械で止める Roslyn analyzer と PR ゲートの GitHub Actions も配る。任意でレイヤードアーキテクチャ規約。加えて PC 側のローカル Unity Accelerator（`127.0.0.1:10080`・公式 Windows サービス常駐・上限 50 GiB）と Unity グローバル Cache Server 設定（GUI 起動でも FBX などの取り込み結果を共有させるユーザー環境変数を含む）を既存環境を保護しつつ冪等に診断・セットアップする（PC 側の設定はリポジトリ無変更・`sync-setup` 対象外。バッチ起動で Accelerator を使い切る引数は CLAUDE.md として配る） |
| `setup-touchdesigner` | TouchDesigner を AI エージェントで開発する一式を導入する。TDMCP 本体（`TDMCP.tox`）を release から取得してプロジェクト直下へ置き、`.mcp.json` へ TDMCP の接続を登録し、CLAUDE.md へ TouchDesigner 操作の方針を配る。`td-*` skill はコンポーネントの Install Skills に任せる |
| `sync-setup` | プラグインのテンプレート更新に、展開済みリポジトリを追随させる。保存フラグで apply.mjs を再適用し、同期 PR を作成して CI が通れば merge する。UserPromptSubmit hook が最初のプロンプトへ差し込む、または手動で `/sync-setup` を実行する |

どちらも**冪等**（再実行安全）で、導入オプションは実行時に対話で確認する。配置物は対象リポジトリの `.claude/` などにコミットされるため、plugin を持たないチームメイトにもそのまま効く。

## Markdown の更新はエージェントが統合する

`.claude/rules/*.md` と `.claude/CLAUDE.md` は、テンプレートが配ったあとプロジェクト側で育つ散文になる。機械的に上書きすればその追記が消え、機械的にスキップすればテンプレの更新が永久に届かない。どちらも取らず、**apply.mjs はこの 2 種類を書かない**:

- 配備先に無ければそのまま配る（判断の余地がない）
- 内容が同じなら何もしない
- **差分があれば書かずに「要マージ」として報告する** — 現物とテンプレ両方のパスを出力する

統合は skill 手順で Claude が行う。判断基準は `skills/merge-contract.md` に単一ソースとして置き、各 skill がそれを読む。要点は「テンプレが扱う話題はテンプレ側を正とし、プロジェクト固有の記述は残す。正面から矛盾する場合はユーザーに確認する」。

`skills/*/templates/claude-md.md` が配る節の単一ソースであり、配る文面をコード内の定数に持ったり、移行を完全一致リストで追いかけたりはしない（文面を変えるたびに伸びる＝腐る書き方のため）。

## テンプレート自動追随

プラグインのテンプレートを更新したとき、展開済みの各プロジェクトを **「検知」と「実行」を分けて** 追随させる:

- apply.mjs は適用時の **skill 版**（`skills/<skill>/SKILL.md` の `version:`）と有効フラグを `.claude/sync-setup-state.json` に記録する（setup-* が同じファイルへ各自のキーでマージ）。
- setup-github が配る 2 つの hook が、記録版と現行の skill 版を **skill ごとに**比較して同期へ繋ぐ（比較の実体は `.claude/hooks/lib/sync-setup-drift.mjs`。差が無ければ即終了。ネットワーク・git は叩かない）。プラグイン全体の版で判定しないのは、setup-unity のテンプレだけ変わった更新で setup-github だけの配備先まで drift 扱いになるため。
  - `sync-setup-check.mjs`（SessionStart）: `systemMessage` でユーザーの画面に 1 行出す。**知らせる役**。
  - `sync-setup-prompt.mjs`（UserPromptSubmit）: そのセッションの最初のプロンプトを `updatedInput` で包み、`/sync-setup` を先に実行させる。**実行のトリガー**。1 セッション 1 回（`session_id` で記録）。スラッシュコマンド・`!`・`#` で始まるプロンプトは展開が壊れるため書き換えず `additionalContext` で渡す。
  - 実行指示を SessionStart 側へ置かないのは、**その時点でモデルが呼ばれないから**。セッションは入力待ちで止まるので、そこに指示を積んでも人が何か打つまで効かず、打たれなければ放置される。Claude が実際に動く最初の瞬間は UserPromptSubmit。
- 実際の同期は `sync-setup` skill（`sync-run.mjs`）が **ユーザーのセッションで** 行う。`--phase=apply`（ガード → sparse worktree 作成 → apply 再適用）→ **要マージの .md を Claude が統合** → `--phase=publish`（commit → push → PR 作成 → worktree 撤去 → CI 待ち → merge）の 3 段。要マージの統合・矛盾メモ・unity プラグインの sha 同期・CI の失敗があれば merge せず PR で人へ回す（条件は `skills/sync-setup/auto-merge.mjs`）。
- 重複 PR 防止（`gh pr list`）・試行上限（同一版 最大2回）・merge 禁止・**作業ツリー分離** を **コードで担保** する（指示文頼みにしない）。同期は origin の default から切った使い捨て worktree の中だけで走るので、ユーザーが編集中でもブランチは動かない。判断を要するのは .md の統合工程だけで、そこを飛ばせないよう `--phase` は必須。事前確認は `sync-run.mjs --dry-run`。hook の無効化は環境変数 `SYNC_SETUP_DISABLE=1`。

既存の展開済みプロジェクトは、一度 setup-* を再実行すれば状態ファイルが生成され、以後の追随対象になる。

## インストール

```
/plugin marketplace add hryooba/project-setup
/plugin install project-setup@hryooba
```

`<plugin>@<marketplace>` の形で打つと、scope 選択の画面を挟まず user scope にそのまま入る。全プロジェクトで skill が使えるようになる。

## 使い方

対象プロジェクトを開いた Claude Code セッションで:

```
/project-setup:setup-github
/project-setup:setup-unity
/project-setup:setup-touchdesigner
```

または「GitHub 運用ルールを導入して」「Unity 規約を入れて」「TDMCP を入れて」のように依頼する。

## 構成

```
skills/
├─ merge-contract.md … 要マージファイルの統合手順（setup-* 共通・単一ソース）
├─ shared/            … setup-* の apply.mjs が共通で使う処理（状態記録・要マージ・上流プラグインの直置き）
├─ setup-github/
│   ├─ SKILL.md
│   ├─ apply.mjs        … インストーラ本体（Node 標準のみ・依存なし）
│   └─ templates/
│       ├─ claude-md.md … CLAUDE.md へ配る節
│       ├─ base/        … 常時導入分（githooks / hooks / rules / create-issue skill）
│       └─ pr-copilot/  … PR 自動レビュー導入時のみ
├─ sync-setup/
│   ├─ SKILL.md
│   ├─ sync-run.mjs     … 同期の実行本体（--phase=apply / publish）
│   ├─ skill-keys.mjs   … 追随の対象になる skill の一覧
│   ├─ skill-version.mjs … skill 版の読み取りと drift 判定（判定規則の正本）
│   └─ state.mjs        … 状態ファイルの読み書きと旧名の解決（規則の正本）
└─ setup-unity/
    ├─ SKILL.md
    ├─ apply.mjs
    ├─ accelerator/     … PC ローカル Unity Accelerator の診断・冪等セットアップ CLI（常駐は公式 Windows サービス）（apply.mjs / sync-setup とは分離）
    │   ├─ cli.mjs      … status / config / cache / editor-prefs / install
    │   └─ lib/         … 4分岐診断・設定・Unity グローバルレジストリ・ユーザー環境変数・待ち受け確認・キャッシュ・導入計画
    ├─ upstream-reproduced/ … 公式 unity プラグインのうち配らずに hook で代替する要素の写し（上流と食い違えば警告）
    └─ templates/
        ├─ claude-md.md … CLAUDE.md へ配る節
        ├─ base/        … 常時導入分（rules / skills / agents）→ .claude/
        ├─ project/     … 常時導入分。**.claude/ の外**へ配る
        │                  （Assets/Analyzers/ の Roslyn analyzer と .github/ の PR ゲート）
        └─ architecture/ … レイヤードアーキテクチャ規約導入時のみ
└─ setup-touchdesigner/
    ├─ SKILL.md
    ├─ apply.mjs
    ├─ upstream.mjs     … 配る TDMCP の release tag と tox の sha256
    ├─ tdmcp-tox.mjs    … TDMCP.tox の取得・照合・配置
    ├─ legacy-skills.mjs … 1.x が直置きした td-* skill の取り除き
    └─ templates/
        └─ claude-md.md … CLAUDE.md へ配る節

analyzers/                … 配布 analyzer の C# ソースとテスト
├─ build.mjs              … dotnet build → DLL を templates/project/ へ焼き込み
├─ source-hash.mjs        … 焼き込み忘れ検知のハッシュ（build と test の単一ソース）
└─ dist.json              … 配布 DLL の生成元記録

scripts/
└─ check-skill-version-bump.mjs … 配布物を変えた PR の skill 版 bump 忘れを CI で止める
```

テンプレートは plugin に同梱されたスナップショット。例外は上流の公式プラグイン（setup-unity の unity プラグイン、setup-touchdesigner の TDMCP.tox）で、コピーを持たず適用時に上流から引く。

## テスト

apply.mjs の冪等性・Markdown の要マージ判定（配る / 触らない / 書かずに報告する）・配らなくなった hook の撤去（実体削除 + settings.json 登録解除）、テンプレ自動追随（sync-setup のフェーズ分割・ガード）は `tests/` のユニットテストで検証する（Node 標準の test runner のみ・依存なし）:

```
node --test "tests/*.test.mjs"
```

配布する Roslyn analyzer の規則そのものは `npm run test:analyzer`（dotnet test）が検証する。
Node 側のテストは「ソースを変えて `npm run build:analyzer` を流し忘れていないか」しか見ない。

CI（`.github/workflows/test.yml`）が PR ごとに両方を実行する。

## eval（skill が引かれるかを検査する）

`npm run test` が見るのは apply.mjs 等の中身、`npm run validate` が見るのは manifest の構造で、
どちらも**「ユーザーのその一言でこの skill が引かれるか」は見ていない**。配布 skill は
SKILL.md の `description` に書いた発火条件で引かれる設計なので、そこを触った変更はこれまで
目視だけで通っていた。その層を機械で採るのが `claude plugin eval`:

```
npm run eval
```

- ケースは `evals/<ケース名>/`（`prompt.md` ＋ `graders/*.md`）。配布 skill ごとに、その skill を
  引くはずの一言を 1 ケース置く。**ケースの正本は `evals/` 配下**、実行内容（対象・閾値・上限）の
  正本は `package.json` の `scripts.eval`。
- grader は `tool_used: Skill` だけ。**skill を完遂させず、引かれたかどうかだけを見る**。各ケースは
  `allowed_tools: [Skill]` と最小の `max_turns` で走るため、skill が実作業（Bash / Write）へ進む前に
  打ち切られる — 「最大ターン到達」は想定どおりの終わり方で、失敗ではない。
- plugin 無しの baseline arm も走り、**Δ（with − without）** が出る。発火が description のおかげで
  あって、プロンプトに skill 名が書いてあったからではないことは、この差で分かる。
- **自分の credential で claude の子プロセスを走らせる有料実行**。費用の上限は `scripts.eval` で
  切ってある。同じ理由で `--trust-plugin` も入れてある（このリポ自身の plugin を、このリポの
  npm script から無人で走らせるため）。
- **CI では走らせていない**。`.github/workflows/test.yml` は lint / test / validate（と analyzer の
  dotnet test）だけで、eval はローカル専用。credential とコストの運用を決めたうえで別途足す。
  実行結果が落ちる `evals/results/` は gitignore。
