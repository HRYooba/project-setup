// Unity Accelerator ローカル運用 CLI エントリポイント。
//
// 使い方:
//   node cli.mjs status [--home <dir>] [--json]
//   node cli.mjs config show [--home <dir>] [--json]
//   node cli.mjs config set [--cache-dir <dir>] [--persist-dir <dir>] [--max-gb <n> | --max-size <str>]
//                           [--evict-gb <n> | --evict-size <str>] [--min-free-percent <n>]
//                           [--host <ip>] [--port <n>] [--http-port <n>] [--binary <path>]
//                           [--idle-timeout-sec <n>] [--allow-non-loopback] [--dry-run] [--home <dir>] [--json]
//                           （設定と併せて固定パスのラッパー <home>/bin/unity-accel(.cmd) と CLI の複製 <home>/app/ を配置する）
//   node cli.mjs acquire --id <leaseId> [--pid <n>] [--owner <name>] [--project <path>]
//                        [--ttl-min <n>] [--idle-timeout-sec <n>] [--no-start] [--home <dir>] [--json]
//                        （--pid 省略時は PID を持たない TTL だけのリース。既定 TTL は 15 分）
//   node cli.mjs release --id <leaseId> [--ignore-unity] [--no-stop] [--force] [--home <dir>] [--json]
//   node cli.mjs start [--idle-timeout-sec <n>] [--home <dir>] [--json]
//   node cli.mjs stop [--ignore-unity] [--force] [--home <dir>] [--json]
//   node cli.mjs leases list [--no-reap] [--home <dir>] [--json]
//   node cli.mjs cache status [--home <dir>] [--json]
//   node cli.mjs cache clean [--dry-run] [--force] [--home <dir>] [--json]
//   node cli.mjs editor-prefs status [--json]
//   node cli.mjs editor-prefs apply [--endpoint <host:port>] [--dry-run] [--force] [--home <dir>] [--json]
//   node cli.mjs editor-prefs disable [--clear-endpoint] [--dry-run] [--json]
//                        （Unity グローバル Cache Server 設定と、取り込み結果キャッシュ上書きのユーザー環境変数を対で扱う）
//   node cli.mjs install plan [--install-dir <dir>] [--home <dir>] [--json]
//   node cli.mjs _watchdog [--idle-timeout-sec <n>] [--home <dir>]   （内部用。acquire / start が切り離して起こす）
//
// 依存なし（Node 標準のみ）。

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIB } from "./lib/constants.mjs";
import {
  acceleratorCfgPath,
  formatBytes,
  loadManagerConfig,
  parseByteSize,
  readJsonStrict,
  saveManagerAndAcceleratorConfig,
} from "./lib/config.mjs";
import {
  applyGlobalCacheServerSettings,
  disableGlobalCacheServerSettings,
  readGlobalCacheServerSettings,
  resolveRegistryBackend,
} from "./lib/registry.mjs";
import { defaultListUnityProcesses, listLeases } from "./lib/leases.mjs";
import {
  acquireAndStart,
  getServerStatus,
  releaseAndMaybeStop,
  startServer,
  stopServer,
} from "./lib/process.mjs";
import { cleanCache, getCacheStatus } from "./lib/cache.mjs";
import { diagnoseSetupState, isExternalWindowsService } from "./lib/diagnose.mjs";
import { buildInstallPlan, detectInstalledBinary, inspectWindowsService } from "./lib/installer.mjs";
import {
  applyImportResultCaching,
  clearImportResultCaching,
  readImportResultCaching,
  resolveUserEnvBackend,
} from "./lib/user-env.mjs";
import { inspectWrapper, installWrapper } from "./lib/wrapper.mjs";
import { ensureWatchdog, runWatchdog } from "./lib/watchdog.mjs";
/* global process, console */

const VALUE_OPTIONS = new Set([
  "--home",
  "--cache-dir",
  "--persist-dir",
  "--max-gb",
  "--max-size",
  "--evict-gb",
  "--evict-size",
  "--min-free-percent",
  "--host",
  "--port",
  "--http-port",
  "--binary",
  "--id",
  "--pid",
  "--owner",
  "--project",
  "--ttl-min",
  "--endpoint",
  "--install-dir",
  "--idle-timeout-sec",
]);

const BOOL_OPTIONS = new Set([
  "--json",
  "--dry-run",
  "--force",
  "--ignore-unity",
  "--no-start",
  "--no-stop",
  "--no-reap",
  "--clear-endpoint",
  "--allow-non-loopback",
  "--help",
  "-h",
]);

export function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      opts.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    if (BOOL_OPTIONS.has(name)) {
      if (eq !== -1) throw new Error(`${name} に値は指定できません。`);
      opts[camelKey(name)] = true;
      continue;
    }
    if (VALUE_OPTIONS.has(name)) {
      const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
      if (value === undefined) throw new Error(`${name} に値がありません。`);
      opts[camelKey(name)] = value;
      continue;
    }
    throw new Error(`不明なオプションです: ${name}`);
  }
  return { positionals, opts };
}

function camelKey(flag) {
  return flag.replace(/^--/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function usageText() {
  return [
    "Unity Accelerator ローカル・オンデマンド管理 CLI",
    "",
    "サブコマンド:",
    "  status                          全体状態（導入・稼働・リース・Unity・レジストリ・キャッシュ）",
    "  config show | set               マネージャ設定と unity-accelerator.cfg の確認・更新（set は固定パスのラッパーも配置）",
    "  acquire --id <id>               リース取得＋必要時オンデマンド起動（複数セッション安全）",
    "  release --id <id>               リース解放＋他利用無し時のみ停止",
    "  start | stop                    直接起動・安全条件付き停止",
    "  （acquire / start で起動するとアイドル自動停止ウォッチドッグも起こす。既定 900 秒、0 で無効）",
    "  leases list [--no-reap]         有効リース確認（既定で陳腐化リースを自動回収）",
    "  cache status | clean            キャッシュ容量確認・安全クリア",
    "  editor-prefs status|apply|disable  Unity グローバル Cache Server 設定と取り込み結果キャッシュ上書き（ユーザー環境変数）の確認・適用・解除",
    "  install plan                    公式インストーラ＋非サービス化手順の生成（読み取り専用）",
    "",
    "共通オプション: --home <dir>  --json  --dry-run",
  ].join("\n");
}

function formatImportResultCaching(s) {
  if (!s.supported) return s.reason;
  return `${s.name}=${s.value ?? "(未設定)"}${s.enabled ? "" : "（未反映）"} [${s.location}]`;
}

function emit(data, opts, renderText) {
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(renderText(data));
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positionals, opts } = parseArgs(argv);
  const [cmd, sub] = positionals;

  if (opts.help || !cmd) {
    console.log(usageText());
    return 0;
  }

  const homeDir = opts.home || undefined;

  if (cmd === "status") {
    const { paths, config, warnings, exists: managerConfigExists } = loadManagerConfig(homeDir);
    const cfgPath = acceleratorCfgPath(config);
    const acceleratorConfig = existsSync(cfgPath) ? readJsonStrict(cfgPath) : null;
    const binary = detectInstalledBinary(config.binaryPath);
    const service = inspectWindowsService();
    const server = await getServerStatus(paths, config);
    const leases = await listLeases(paths, { reap: true });
    const unityProcesses = defaultListUnityProcesses();
    const backend = resolveRegistryBackend();
    const editorPrefs = readGlobalCacheServerSettings(backend);
    const importResultCaching = readImportResultCaching(resolveUserEnvBackend());
    const cache = await getCacheStatus(paths, config);
    const wrapper = inspectWrapper(paths);
    const diagnosis = diagnoseSetupState({
      config,
      managerConfigExists,
      acceleratorConfig,
      binary,
      service,
      server,
      editorPrefs,
      importResultCaching,
      wrapper,
    });
    const payload = {
      paths: { home: paths.home },
      config,
      warnings,
      binary,
      service,
      wrapper,
      server,
      leases,
      unityProcesses,
      editorPrefs,
      importResultCaching,
      cache,
      diagnosis,
    };
    emit(payload, opts, (d) =>
      [
        `診断: ${d.diagnosis.state} — ${d.diagnosis.summary}`,
        ...d.diagnosis.conflicts.map((c) => `  [競合] ${c.detail}`),
        ...d.diagnosis.missing.map((m) => `  [不足] ${m.detail}`),
        `ホーム: ${d.paths.home}`,
        `バイナリ: ${d.binary.found ? `導入済み (${d.binary.path})` : `未導入 (${d.binary.path})`}`,
        d.service.supported
          ? `Windows サービス (${d.service.serviceName}): ${d.service.installed ? `登録あり (running=${d.service.running}, start=${d.service.startType})` : "未登録"}`
          : null,
        `ラッパー: ${d.wrapper.installed ? (d.wrapper.current ? "配置済み" : "要更新") : "未配置"} (${d.wrapper.cmdPath})`,
        `サーバー: ${d.server.status} (${d.server.endpoint}${d.server.pid ? `, PID=${d.server.pid}` : ""})`,
        `有効リース: ${d.leases.activeLeases.length} 件（回収: ${d.leases.reaped.length} 件）`,
        `稼働中 Unity: ${d.unityProcesses.length} 件`,
        `Unity グローバル設定: ${d.editorPrefs.supported ? `${d.editorPrefs.modeLabel} / ${d.editorPrefs.endpoint ?? "(未設定)"}` : d.editorPrefs.reason}`,
        `取り込み結果キャッシュ上書き: ${formatImportResultCaching(d.importResultCaching)}`,
        `キャッシュ: ${d.cache.usedFormatted} / ${d.cache.maxFormatted} (${d.cache.usagePercent}%) [${d.cache.cacheDir}]`,
      ]
        .filter(Boolean)
        .join("\n")
    );
    return 0;
  }

  if (cmd === "config") {
    if (sub === "show" || !sub) {
      const { paths, config, warnings, exists } = loadManagerConfig(homeDir);
      const cfgPath = acceleratorCfgPath(config);
      const accCfg = existsSync(cfgPath) ? readJsonStrict(cfgPath) : null;
      const payload = {
        managerConfigPath: paths.managerConfigPath,
        managerConfigExists: exists,
        acceleratorConfigPath: cfgPath,
        acceleratorConfigExists: accCfg !== null,
        config,
        acceleratorConfig: accCfg,
        warnings,
      };
      emit(payload, opts, (d) =>
        [
          `manager.json: ${d.managerConfigPath} (${d.managerConfigExists ? "存在" : "未作成・既定値"})`,
          `unity-accelerator.cfg: ${d.acceleratorConfigPath} (${d.acceleratorConfigExists ? "存在" : "未作成"})`,
          `エンドポイント: ${d.config.host}:${d.config.port} (HTTP: ${d.config.httpPort})`,
          `キャッシュ先: ${d.config.cacheDir}`,
          `上限 / 退避目標: ${formatBytes(d.config.maxCacheBytes)} / ${formatBytes(d.config.evictUntilBytes)} (空き下限 ${d.config.minFreePercent}%)`,
          `バイナリ: ${d.config.binaryPath}`,
          ...(d.warnings.length ? ["警告:", ...d.warnings.map((w) => `  - ${w}`)] : []),
        ].join("\n")
      );
      return 0;
    }

    if (sub === "set") {
      const service = inspectWindowsService();
      if (isExternalWindowsService(service) && !opts.force) {
        const blocked = {
          blocked: true,
          conflict: true,
          dryRun: Boolean(opts.dryRun),
          service,
          reason:
            `Windows サービス "${service.serviceName}" が別運用中` +
            `（running=${service.running}, startType=${service.startType}）のため設定を書き換えません` +
            "（上書きする場合は --force を指定してください）。",
        };
        emit(blocked, opts, (d) => `警告（スキップ）: ${d.reason}`);
        return 2;
      }

      const patch = {};
      if (opts.cacheDir !== undefined) patch.cacheDir = opts.cacheDir;
      if (opts.persistDir !== undefined) patch.persistDir = opts.persistDir;
      if (opts.host !== undefined) patch.host = opts.host;
      if (opts.port !== undefined) patch.port = Number(opts.port);
      if (opts.httpPort !== undefined) patch.httpPort = Number(opts.httpPort);
      if (opts.binary !== undefined) patch.binaryPath = opts.binary;
      if (opts.minFreePercent !== undefined) patch.minFreePercent = Number(opts.minFreePercent);
      if (opts.maxGb !== undefined) patch.maxCacheBytes = Math.floor(Number(opts.maxGb) * GIB);
      if (opts.maxSize !== undefined) patch.maxCacheBytes = parseByteSize(opts.maxSize);
      if (opts.evictGb !== undefined) patch.evictUntilBytes = Math.floor(Number(opts.evictGb) * GIB);
      if (opts.evictSize !== undefined) patch.evictUntilBytes = parseByteSize(opts.evictSize);
      if (opts.idleTimeoutSec !== undefined) patch.idleTimeoutSec = Number(opts.idleTimeoutSec);

      const saved = saveManagerAndAcceleratorConfig(homeDir, patch, {
        dryRun: Boolean(opts.dryRun),
        allowNonLoopback: Boolean(opts.allowNonLoopback),
      });
      const wrapper = installWrapper(saved.paths, { dryRun: Boolean(opts.dryRun) });
      const res = { ...saved, wrapper };
      emit(res, opts, (d) =>
        [
          d.dryRun ? "[dry-run] 設定は書き込んでいません。" : "設定を更新しました。",
          `manager.json: ${d.managerConfigPath}`,
          `unity-accelerator.cfg: ${d.acceleratorConfigPath}`,
          `エンドポイント: ${d.config.host}:${d.config.port} (HTTP: ${d.config.httpPort})`,
          `キャッシュ先: ${d.config.cacheDir}`,
          `上限 / 退避目標: ${formatBytes(d.config.maxCacheBytes)} / ${formatBytes(d.config.evictUntilBytes)}`,
          `アイドル自動停止: ${d.config.idleTimeoutSec > 0 ? `${d.config.idleTimeoutSec} 秒` : "無効"}`,
          `ラッパー: ${d.wrapper.action} (${d.wrapper.cmdPath} / ${d.wrapper.shPath})`,
          ...(d.warnings.length ? ["警告:", ...d.warnings.map((w) => `  - ${w}`)] : []),
        ].join("\n")
      );
      return 0;
    }

    throw new Error(`不明な config サブコマンドです: ${sub}（使用可能: show / set）`);
  }

  if (cmd === "acquire") {
    if (!opts.id) throw new Error("acquire には --id <leaseId> が必須です。");
    const { paths, config } = loadManagerConfig(homeDir);
    const ttlMs = opts.ttlMin !== undefined ? Number(opts.ttlMin) * 60_000 : undefined;
    // CLI プロセスは acquire の直後に終わるので、既定では自分の PID を記録しない（TTL だけのリース）。
    const pid = opts.pid !== undefined ? Number(opts.pid) : null;
    const acquired = await acquireAndStart(
      paths,
      config,
      { leaseId: opts.id, pid, owner: opts.owner || "cli", projectPath: opts.project || null, ttlMs },
      { noStart: Boolean(opts.noStart) }
    );
    const res = { ...acquired, watchdog: watchdogFor(acquired.server, paths, config, opts) };
    emit(res, opts, (d) =>
      [
        `リース取得: ${d.lease.lease.leaseId} (PID=${d.lease.lease.pid ?? "なし（TTL のみ）"}, 期限 ${d.lease.lease.expiresAt}, 有効リース計 ${d.lease.activeLeases.length} 件, 回収 ${d.lease.reaped.length} 件)`,
        `サーバー: ${d.server.action}${d.server.endpoint ? ` (${d.server.endpoint}, PID=${d.server.pid ?? "external"})` : ""}`,
        `ウォッチドッグ: ${d.watchdog.action}${d.watchdog.pid ? ` (PID=${d.watchdog.pid})` : ""}`,
      ].join("\n")
    );
    return 0;
  }

  if (cmd === "release") {
    if (!opts.id) throw new Error("release には --id <leaseId> が必須です。");
    const { paths, config } = loadManagerConfig(homeDir);
    const res = await releaseAndMaybeStop(
      paths,
      config,
      { leaseId: opts.id },
      {
        noStop: Boolean(opts.noStop),
        ignoreUnity: Boolean(opts.ignoreUnity),
        force: Boolean(opts.force),
      }
    );
    emit(res, opts, (d) =>
      [
        `リース解放: ${d.lease.leaseId} (${d.lease.released ? "解放済み" : "該当なし"}, 残存リース ${d.lease.activeLeases.length} 件, 回収 ${d.lease.reaped.length} 件)`,
        `サーバー: ${d.server.action}${d.server.reason ? ` — ${d.server.reason}` : ""}`,
      ].join("\n")
    );
    return 0;
  }

  if (cmd === "start") {
    const { paths, config } = loadManagerConfig(homeDir);
    const server = await startServer(paths, config);
    const res = { ...server, watchdog: watchdogFor(server, paths, config, opts) };
    emit(res, opts, (d) =>
      [
        `サーバー: ${d.action} (${d.endpoint}${d.pid ? `, PID=${d.pid}` : ""})`,
        `ウォッチドッグ: ${d.watchdog.action}${d.watchdog.pid ? ` (PID=${d.watchdog.pid})` : ""}`,
      ].join("\n")
    );
    return 0;
  }

  if (cmd === "_watchdog") {
    const { paths, config } = loadManagerConfig(homeDir);
    const res = await runWatchdog(paths, config, { idleTimeoutSec: idleTimeoutSecFrom(opts, config) });
    console.log(`[${new Date().toISOString()}] watchdog(pid=${process.pid}) 終了: ${JSON.stringify(res)}`);
    return 0;
  }

  if (cmd === "stop") {
    const { paths, config } = loadManagerConfig(homeDir);
    const res = await stopServer(paths, config, {
      ignoreUnity: Boolean(opts.ignoreUnity),
      force: Boolean(opts.force),
    });
    emit(res, opts, (d) => `サーバー: ${d.action}${d.reason ? ` — ${d.reason}` : ""}`);
    return res.blocked ? 2 : 0;
  }

  if (cmd === "leases") {
    if (sub !== "list" && sub) throw new Error(`不明な leases サブコマンドです: ${sub}`);
    const { paths } = loadManagerConfig(homeDir);
    const res = await listLeases(paths, { reap: !opts.noReap });
    emit(res, opts, (d) =>
      [
        `有効リース: ${d.activeLeases.length} 件`,
        ...d.activeLeases.map((l) => `  - ${l.leaseId} (pid=${l.pid}, owner=${l.owner}, expires=${l.expiresAt})`),
        ...(d.reaped.length ? [`回収した陳腐化リース: ${d.reaped.length} 件`] : []),
      ].join("\n")
    );
    return 0;
  }

  if (cmd === "cache") {
    const { paths, config } = loadManagerConfig(homeDir);
    if (sub === "status" || !sub) {
      const res = await getCacheStatus(paths, config);
      emit(res, opts, (d) =>
        [
          `キャッシュ先: ${d.cacheDir} (${d.exists ? "存在" : "未作成"})`,
          `使用量: ${d.usedFormatted} / ${d.maxFormatted} (${d.usagePercent}%, 残り ${d.remainingFormatted})`,
          `ファイル数: ${d.fileCount}${d.largestFile ? ` (最大: ${d.largestFile.formatted})` : ""}`,
          `退避目標: ${d.evictUntilFormatted}（ヘッドルーム ${d.evictionHeadroomFormatted} / 4.17 GiB 単一アーティファクト許容: ${d.headroomFits417GbArtifact ? "OK" : "不足注意"}）`,
        ].join("\n")
      );
      return 0;
    }
    if (sub === "clean") {
      const res = await cleanCache(paths, config, { dryRun: Boolean(opts.dryRun), force: Boolean(opts.force) });
      emit(res, opts, (d) =>
        d.blocked
          ? `中止: ${d.reason}`
          : `${d.dryRun ? "[dry-run] " : ""}キャッシュ清掃: ${d.reclaimedFormatted} (${d.removedFileCount ?? 0} ファイル)`
      );
      return res.blocked ? 2 : 0;
    }
    throw new Error(`不明な cache サブコマンドです: ${sub}（使用可能: status / clean）`);
  }

  if (cmd === "editor-prefs") {
    const backend = resolveRegistryBackend();
    const envBackend = resolveUserEnvBackend();
    if (sub === "status" || !sub) {
      const res = { ...readGlobalCacheServerSettings(backend), importResultCaching: readImportResultCaching(envBackend) };
      emit(res, opts, (d) =>
        [
          ...(d.supported
            ? [
                `バックエンド: ${d.backend} (${d.keyPath})`,
                `状態: ${d.modeLabel}`,
                `エンドポイント: ${d.endpoint ?? "(未設定)"}`,
                `レジストリ値名: ${d.valueNames.mode} / ${d.valueNames.ip}`,
              ]
            : [d.reason]),
          `取り込み結果キャッシュ上書き: ${formatImportResultCaching(d.importResultCaching)}`,
        ].join("\n")
      );
      return 0;
    }
    if (sub === "apply") {
      const { config } = loadManagerConfig(homeDir);
      const endpoint = opts.endpoint || `${config.host}:${config.port}`;
      const dryRun = Boolean(opts.dryRun);
      const prefs = applyGlobalCacheServerSettings(backend, { endpoint, dryRun, force: Boolean(opts.force) });
      // 管理外の共有サーバを保護して止めた回は、環境変数も触らない（その Cache Server の運用に口を出さない）。
      const importResultCaching = prefs.blocked
        ? { ...readImportResultCaching(envBackend), dryRun, changed: false, skipped: true }
        : applyImportResultCaching(envBackend, { dryRun });
      const res = { ...prefs, importResultCaching };
      emit(res, opts, (d) => {
        if (d.blocked) return `警告（スキップ）: ${d.reason}`;
        const env = d.importResultCaching;
        return [
          !d.supported
            ? d.reason
            : d.dryRun
              ? "[dry-run] レジストリは書き換えていません。"
              : d.changed
                ? d.forced
                  ? `Unity グローバル Cache Server 設定を強制上書きしました（旧: ${d.overwroteEndpoint}）。`
                  : "Unity グローバル Cache Server 設定を適用しました。"
                : "Unity グローバル Cache Server 設定: 変更なし（適用済み）。",
          ...(d.supported ? [`キー: ${d.keyPath}`, `エンドポイント: ${d.endpoint}`] : []),
          !env.supported
            ? env.reason
            : env.dryRun
              ? `[dry-run] ユーザー環境変数 ${env.after.name}=1 は書き込んでいません。`
              : env.changed
                ? `ユーザー環境変数 ${env.after.name}=1 を設定しました（以後に起動するプロセスから有効。起動済みの Unity Hub・シェルは再起動が要る）。`
                : `ユーザー環境変数 ${env.after.name}=1: 変更なし（設定済み）。`,
        ].join("\n");
      });
      return prefs.blocked ? 2 : 0;
    }
    if (sub === "disable") {
      const dryRun = Boolean(opts.dryRun);
      const prefs = disableGlobalCacheServerSettings(backend, { clearEndpoint: Boolean(opts.clearEndpoint), dryRun });
      const res = { ...prefs, importResultCaching: clearImportResultCaching(envBackend, { dryRun }) };
      emit(res, opts, (d) => {
        const env = d.importResultCaching;
        return [
          d.supported
            ? d.dryRun
              ? "[dry-run] レジストリは書き換えていません。"
              : d.changed
                ? "Unity グローバル Cache Server 設定を無効化しました。"
                : "Unity グローバル Cache Server 設定: 変更なし（無効化済み）。"
            : d.reason,
          ...(d.supported ? [`キー: ${d.keyPath}`] : []),
          !env.supported
            ? env.reason
            : env.keptForeignValue !== null
              ? `ユーザー環境変数 ${env.before.name} は本ツールの値（1）ではないため残しました（現在: ${env.keptForeignValue}）。`
              : env.dryRun
                ? `[dry-run] ユーザー環境変数 ${env.before.name} は消していません。`
                : env.changed
                  ? `ユーザー環境変数 ${env.before.name} を削除しました。`
                  : `ユーザー環境変数 ${env.before.name}: 変更なし（未設定）。`,
        ].join("\n");
      });
      return 0;
    }
    throw new Error(`不明な editor-prefs サブコマンドです: ${sub}（使用可能: status / apply / disable）`);
  }

  if (cmd === "install") {
    if (sub !== "plan" && sub) throw new Error(`不明な install サブコマンドです: ${sub}（使用可能: plan）`);
    const { paths, config, exists: managerConfigExists } = loadManagerConfig(homeDir);
    const cfgPath = acceleratorCfgPath(config);
    const acceleratorConfig = existsSync(cfgPath) ? readJsonStrict(cfgPath) : null;
    const plan = buildInstallPlan(config, { installDir: opts.installDir });
    const server = await getServerStatus(paths, config);
    const editorPrefs = readGlobalCacheServerSettings(resolveRegistryBackend());
    const importResultCaching = readImportResultCaching(resolveUserEnvBackend());
    const diagnosis = diagnoseSetupState({
      config,
      managerConfigExists,
      acceleratorConfig,
      binary: plan.binary,
      service: plan.service,
      server,
      editorPrefs,
      importResultCaching,
      wrapper: inspectWrapper(paths),
    });
    const res = { ...plan, diagnosis };
    emit(res, opts, (d) =>
      [
        `診断: ${d.diagnosis.state} — ${d.diagnosis.summary}`,
        ...d.diagnosis.conflicts.map((c) => `  [競合] ${c.detail}`),
        `公式インストーラ: ${d.installerVersion} (${d.releaseDate})`,
        `バイナリ状態: ${d.binary.found ? `導入済み (${d.binary.path})` : `未導入 (${d.binary.path})`}`,
        d.service.supported
          ? `Windows サービス: ${d.service.installed ? `登録あり (running=${d.service.running}, start=${d.service.startType})` : "未登録"}`
          : null,
        "",
        "非サービス導入手順:",
        ...d.steps.flatMap((s) => [`  ${s.step}. ${s.title}`, `     ${s.command}`, ...(s.note ? [`     ※ ${s.note}`] : [])]),
      ]
        .filter((x) => x !== null)
        .join("\n")
    );
    return 0;
  }

  throw new Error(`不明なコマンドです: ${cmd}`);
}

function idleTimeoutSecFrom(opts, config) {
  if (opts.idleTimeoutSec === undefined) return config.idleTimeoutSec;
  const n = Number(opts.idleTimeoutSec);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--idle-timeout-sec が不正です: ${opts.idleTimeoutSec}（0 以上の秒数）`);
  return n;
}

// 管理下で起動している Accelerator にだけウォッチドッグを付ける（管理外のリスナーは止められないので見張らない）。
function watchdogFor(server, paths, config, opts) {
  if (!server?.running || !server.managed) return { action: "not-applicable" };
  return ensureWatchdog(paths, { idleTimeoutSec: idleTimeoutSecFrom(opts, config) });
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isExecutedDirectly()) {
  runCli().then(
    (code) => {
      process.exit(code);
    },
    (err) => {
      console.error(`エラー: ${err.message}`);
      process.exit(1);
    }
  );
}
