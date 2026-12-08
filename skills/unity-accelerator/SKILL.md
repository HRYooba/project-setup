---
name: unity-accelerator
description: >
  ローカル PC 上の Unity Accelerator（アセット取り込みキャッシュサーバー、`127.0.0.1:10080`）を
  非サービス・オンデマンドで導入・設定・起動停止・容量管理するコマンド。ユーザーが
  「Unity Accelerator を導入」「キャッシュサーバーを設定」「Accelerator を起動/停止」
  「unity-accelerator」「アセットインポートのキャッシュを共有」などと依頼したとき、
  および複数 bot / worktree 間で Unity のインポートキャッシュを安全に使い回すときに使う。
  PC グローバル設定（Windows レジストリの Unity Editor 5.x）で全 Unity プロジェクト横断に効かせ、
  各リポジトリの ProjectSettings/EditorSettings.asset は変更しない。複数セッション共存時の
  アトミックなリース管理・陳腐化リース自動回収・稼働中 Unity.exe ガード・50 GiB 容量管理を備える。
version: 1.0.0
argument-hint: "[status | config | acquire | release | start | stop | cache | editor-prefs | install]"
---

# Unity Accelerator（ローカル・オンデマンド運用）

PC ローカルの **Unity Accelerator**（`127.0.0.1:10080`）を**常駐させず**、複数 bot・複数 worktree の Unity プロジェクト間で安全に共有するための運用スキル。

- **リポジトリ無変更で全案件に効く**: Unity プロジェクトの `ProjectSettings/EditorSettings.asset` は初期値 `m_CacheServerMode: 0`（Use global settings）。PC グローバルの `EditorPrefs`（Windows レジストリ `HKCU\Software\Unity Technologies\Unity Editor 5.x`）を設定するだけで全プロジェクト横断に効く
- **非サービス・オンデマンド起動**: 常駐 Windows サービスにはしない。利用開始時に `acquire` で起動し、他セッション・稼働中 `Unity.exe` がゼロになった時だけ `release` / `stop` で閉じる
- **停止時の自動フォールバック**: Accelerator が停止中でも Unity は自動的にローカル取り込みへフォールバックする（通常の Unity 作業を壊さない）
- **ループバック専用**: Unity Accelerator には認証機構が無いため、既定で `127.0.0.1` にのみバインドする

## アーキテクチャとライフサイクル

```mermaid
flowchart LR
  subgraph Bots["利用元（複数 bot / 作業セッション）"]
    B1["Session / Bot A"]
    B2["Session / Bot B"]
    U["Unity Editor (m_CacheServerMode: 0)"]
  end

  subgraph Tool["skills/unity-accelerator/cli.mjs"]
    L["leases.mjs<br/>アトミックロック + PID生存/TTL回収"]
    P["process.mjs<br/>非サービス run 起動/停止 + Unity.exe ガード"]
    C["config.mjs / cache.mjs<br/>manager.json + unity-accelerator.cfg (50 GiB)"]
    R["registry.mjs<br/>Unity Editor 5.x (CacheServer2Mode=0, IP)"]
  end

  subgraph LocalHost["ローカル PC（127.0.0.1 専用）"]
    ACC["unity-accelerator.exe run<br/>Protobuf :10080 / HTTP :18080"]
    DISK["cacheDir (既定 50 GiB 上限 / 40 GiB 退避目標)"]
  end

  B1 -->|"acquire / release"| L
  B2 -->|"acquire / release"| L
  L --> P
  C --> ACC
  P -->|"spawn / stop"| ACC
  ACC <--> DISK
  R -.->|"グローバル EditorPrefs"| U
  U <-->|"TCP 127.0.0.1:10080 (停止時はローカルへフォールバック)"| ACC
```

```mermaid
sequenceDiagram
  participant A as Bot A
  participant B as Bot B
  participant CLI as unity-accelerator CLI
  participant ACC as unity-accelerator.exe (:10080)

  A->>CLI: acquire --id bot-a --pid <PID_A>
  CLI->>CLI: ロック取得 → 陳腐化リース回収 → bot-a 登録
  CLI->>ACC: 起動 (run --persist <dir>) & TCP 待機
  B->>CLI: acquire --id bot-b --pid <PID_B>
  CLI->>CLI: ロック取得 → bot-b 登録 (既存プロセス再利用)
  A->>CLI: release --id bot-a
  CLI->>CLI: bot-a 解放 → bot-b 残存のため停止しない (kept-running)
  B->>CLI: release --id bot-b
  CLI->>CLI: bot-b 解放 → 残存 0 件 & Unity.exe 0 件を確認
  CLI->>ACC: 停止 (SIGTERM / taskkill) & server.json 削除
```

## CLI コマンド一覧

すべてのコマンドは `--json`（機械可読出力）と `--home <dir>`（配置先差し替え）に対応する。

```bash
CLI="node ${CLAUDE_PLUGIN_ROOT}/skills/unity-accelerator/cli.mjs"

# 1. 現状確認（導入・稼働・リース・Unity.exe・レジストリ・キャッシュ）
$CLI status

# 2. 非サービス導入手順の確認（読み取り専用）
$CLI install plan

# 3. 保存先と上限容量の設定（既定: 50 GiB / 退避目標 40 GiB / 127.0.0.1:10080 / HTTP 18080）
$CLI config show
$CLI config set --cache-dir "D:\unity-accelerator-cache" --max-gb 50 --evict-gb 40
$CLI config set --dry-run --max-gb 80   # 変更前の確認

# 4. Unity グローバル Cache Server 設定の確認・適用・解除
$CLI editor-prefs status
$CLI editor-prefs apply --dry-run
$CLI editor-prefs apply --endpoint 127.0.0.1:10080
$CLI editor-prefs disable

# 5. オンデマンド運用（作業開始・終了）
$CLI acquire --id "worker-1" --pid $$ --owner "orca-worker" --project "<project-dir>"
$CLI release --id "worker-1"

# 6. リース・キャッシュ管理
$CLI leases list
$CLI cache status
$CLI cache clean --dry-run
```

## Unity 6 グローバル設定（Windows レジストリ実態）

Unity 6（`6000.3` / `6000.6` の `AssetPipelinePreferences.cs` および実機レジストリで検証済み）:

- キー: `HKCU\Software\Unity Technologies\Unity Editor 5.x`
- 値名ハッシュ: `djb2 XOR`（`h = 5381; h = ((h * 33) ^ byte) >>> 0` → `<name>_h<uint32>`）
- **`CacheServer2Mode_h2556075229`**（`REG_DWORD`）: **`0` = Enabled**, **`1` = Disabled**（未設定時は Disabled 扱い。`0` が有効である点に注意）
- **`CacheServer2IPAddress_h2809335089`**（`REG_BINARY`）: UTF-8 文字列 + 末尾 NUL バイト（`0x00`）、例: `127.0.0.1:10080\0`

## 4 GB 超の単一アーティファクト（例: 4.17 GB FBX）に関する注意点

1. **プロトコル上限ではなく RAM と退避ヘッドルームが律速**:
   - Unity Accelerator v1（Asset Database v2 用 Protobuf + TCP ストリーム）自体に 4 GB の固定上限は確認されていないが、公式要件で「**最大単一アセット以上の空き RAM**」が明記されている。物理 32 GB マシンでは、巨大 FBX インポート時に他 Unity プロセスを並行稼働させるとスワップ起因のソケットタイムアウト（`TcpStream Send failed` / `Failed to upload artifact`）を起こしやすい
2. **退避ヘッドルーム（`max - evictUntil`）を 4.17 GiB 以上確保する**:
   - 既定値（上限 50 GiB・退避目標 40 GiB・空き下限 5%）は 10 GiB のヘッドルームを持ち、4 GB 超アーティファクト書き込み直後の LRU 退避スラッシングを防ぐ。`config set` はヘッドルームが 4.17 GiB 未満だと警告を出す
3. **非同期アップロード完了を待ってから終了する**:
   - Unity Editor はインポート後のアーティファクトをバックグラウンドでアップロードする。バッチ実行（`-quit`）では `-cacheServerWaitForUploadCompletion` および `-cacheServerWaitForConnection 5000` を付与し、アップロード途中で Editor や Accelerator を閉じない
   - `release` / `stop` は稼働中 `Unity.exe` を検出すると既定で停止を保留し、アップロード中断や `bbolt` ロック破損を防ぐ

## 注意

- このスキルは**マシンローカルな運用ツール**であり、対象プロジェクトのリポジトリへファイルを書き込まない（`sync-setup` の対象外）
- ライブ環境へのソフト導入・サービス無効化・レジストリ書き換えを行う前は、必ず `--dry-run` や `install plan` で対象を確認し、他作業中の Unity Editor が無いことを確かめる
