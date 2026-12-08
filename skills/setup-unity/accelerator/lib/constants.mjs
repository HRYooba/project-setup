// Unity Accelerator 連携の定数定義（単一ソース）。
//
// 依存なし（Node 標準のみ）。

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

// ローカル専用バインド（Unity Accelerator には組み込みアクセス制御が無いため 127.0.0.1 を既定とする）。
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 10080;
// ダッシュボード・ヘルスチェック（/api/agent-health）・Prometheus（/metrics）用。
// 80 は Windows で管理者権限／HTTP.sys 競合を起こすため、非特権ローカルポートを使う。
export const DEFAULT_HTTP_PORT = 18080;

// キャッシュ容量管理の既定値。
// 4.17 GB 級の単一アーティファクト（ダンス FBX 等）を退避ループ無く収めるため、
// 上限 50 GiB・退避目標 40 GiB（10 GiB のヘッドルーム）を既定とする。
export const DEFAULT_MAX_CACHE_GB = 50;
export const DEFAULT_MAX_CACHE_BYTES = DEFAULT_MAX_CACHE_GB * GIB;
export const DEFAULT_EVICT_RATIO = 0.8;
export const DEFAULT_EVICT_UNTIL_BYTES = Math.floor(DEFAULT_MAX_CACHE_BYTES * DEFAULT_EVICT_RATIO);
export const DEFAULT_MIN_FREE_PERCENT = 5;
export const MIN_RECOMMENDED_CACHE_BYTES = 10 * GIB;
export const LARGE_ARTIFACT_REFERENCE_BYTES = Math.round(4.17 * GIB);

// リース・ロック制御の既定値。
export const DEFAULT_LEASE_TTL_MS = 6 * 60 * 60 * 1000; // 6 時間（PID 再利用対策の安全弁）
// PID を持たないリース（ラッパー経由の acquire は呼び出し元プロセスがすぐ終わるため PID で生死を測れない）
// は TTL だけが回収条件になる。リースが守るのは acquire から Editor が立つまでで、立った後は
// Unity.exe ガードが停止を止めるため、TTL は Editor の作業時間を覆わなくてよい。
// release 忘れで常駐が延びる上限は「この TTL + アイドル秒数」になるので短く保つ。
export const DEFAULT_PIDLESS_LEASE_TTL_MS = 15 * 60 * 1000; // 15 分
export const DEFAULT_LOCK_TIMEOUT_MS = 5000;
export const DEFAULT_LOCK_STALE_MS = 30_000;
export const DEFAULT_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_STOP_TIMEOUT_MS = 10_000;

// アイドル自動停止ウォッチドッグ。有効リース 0 件かつ稼働中 Unity.exe 0 件がこの秒数続いたら停止する。
// 0 は無効（ウォッチドッグを起こさない）。
export const DEFAULT_IDLE_TIMEOUT_SEC = 900;
// 監視間隔の上下限。明示 stop 後にウォッチドッグが残る時間の上限が WATCHDOG_MAX_POLL_MS になる。
export const WATCHDOG_MIN_POLL_MS = 200;
export const WATCHDOG_MAX_POLL_MS = 5000;

// Unity 6 グローバル Cache Server 設定（EditorPrefs）。
// Unity 6000.3 / 6000.6 の AssetPipelinePreferences.cs およびローカル実機レジストリで検証済み:
//   - レジストリキー: HKCU\Software\Unity Technologies\Unity Editor 5.x
//   - CacheServer2Mode: REG_DWORD（Enabled = 0, Disabled = 1。未設定時の既定は Disabled = 1）
//   - CacheServer2IPAddress: REG_BINARY（UTF-8 + 末尾 NUL バイト 0x00）
export const UNITY_EDITOR_PREFS_REG_PATH_PS = "HKCU:\\Software\\Unity Technologies\\Unity Editor 5.x";
export const UNITY_EDITOR_PREFS_REG_KEY_WIN = "HKCU\\Software\\Unity Technologies\\Unity Editor 5.x";
export const CACHE_SERVER2_MODE_PREF = "CacheServer2Mode";
export const CACHE_SERVER2_IP_PREF = "CacheServer2IPAddress";
export const CACHE_SERVER2_MODE = Object.freeze({
  ENABLED: 0,
  DISABLED: 1,
});

// Unity 公式 Accelerator インストーラ情報（Unity 6000.3 公式マニュアルより）。
export const OFFICIAL_INSTALLER = Object.freeze({
  version: "v1.6.19+g101b198b",
  releaseDate: "2026-11-04",
  windowsUrl:
    "https://download-accelerator.unity3d.com/v1.6.19+g101b198b/windows/unity-accelerator-v1.6.19+g101b198b-windows-x64-installer.exe",
  macUrl:
    "https://download-accelerator.unity3d.com/v1.6.19+g101b198b/osx/unity-accelerator-v1.6.19+g101b198b-osx-installer.dmg",
  linuxUrl:
    "https://download-accelerator.unity3d.com/v1.6.19+g101b198b/linux/unity-accelerator-v1.6.19+g101b198b-linux-x64-installer.run",
  defaultWindowsInstallDir: "C:\\Program Files\\Unity\\accelerator",
  defaultWindowsBinary: "C:\\Program Files\\Unity\\accelerator\\unity-accelerator.exe",
  // sc.exe が受け付けるのはサービス名。v1.6.19 の公式インストーラが登録するのは "UnityAccelerator"
  // （表示名が "Unity Accelerator"）。インストーラ自身も旧版の名前として "Unity Accelerator" を探すので両方見る。
  windowsServiceName: "UnityAccelerator",
  windowsServiceDisplayName: "Unity Accelerator",
  legacyWindowsServiceNames: Object.freeze(["Unity Accelerator"]),
});
