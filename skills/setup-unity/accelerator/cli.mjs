// Unity Accelerator ローカル運用 CLI エントリポイント。
//
// 常駐は公式 Windows サービス "UnityAccelerator"（自動起動）に任せ、この CLI は診断と設定だけを担う。
//
// 使い方:
//   node cli.mjs status [--home <dir>] [--json]
//   node cli.mjs config show [--home <dir>] [--json]
//   node cli.mjs config set [--cache-dir <dir>] [--persist-dir <dir>] [--max-gb <n> | --max-size <str>]
//                           [--evict-gb <n> | --evict-size <str>] [--min-free-percent <n>]
//                           [--host <ip>] [--port <n>] [--http-port <n>] [--binary <path>]
//                           [--allow-non-loopback] [--force] [--dry-run] [--home <dir>] [--json]
//                           （サービスが管理先と別の --persist で運用中なら既定で拒否し、--force のときだけ書く）
//                           （サービスは cfg を起動時にしか読まないため、cfg が変わったら再起動の案内を出す）
//   node cli.mjs cache status [--home <dir>] [--json]
//   node cli.mjs cache clear [--dry-run] [--home <dir>] [--json]   （サービス停止中のみ）
//   node cli.mjs editor-prefs status [--json]
//   node cli.mjs editor-prefs apply [--endpoint <host:port>] [--dry-run] [--force] [--home <dir>] [--json]
//   node cli.mjs editor-prefs disable [--clear-endpoint] [--dry-run] [--json]
//                        （Unity グローバル Cache Server 設定と、取り込み結果キャッシュ上書きのユーザー環境変数を対で扱う）
//   node cli.mjs install plan [--install-dir <dir>] [--home <dir>] [--json]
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
import { getServerStatus } from "./lib/server.mjs";
import { clearCache, getCacheStatus } from "./lib/cache.mjs";
import { diagnoseSetupState, isForeignServicePersist } from "./lib/diagnose.mjs";
import {
  buildInstallPlan,
  detectInstalledBinary,
  inspectWindowsService,
  serviceRestartCommand,
} from "./lib/installer.mjs";
import {
  applyImportResultCaching,
  clearImportResultCaching,
  readImportResultCaching,
  resolveUserEnvBackend,
} from "./lib/user-env.mjs";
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
  "--endpoint",
  "--install-dir",
]);

const BOOL_OPTIONS = new Set(["--json", "--dry-run", "--force", "--clear-endpoint", "--allow-non-loopback", "--help", "-h"]);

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
    "Unity Accelerator ローカル管理 CLI（常駐は公式 Windows サービス UnityAccelerator）",
    "",
    "サブコマンド:",
    "  status                          全体状態（導入・サービス・待ち受け・レジストリ・キャッシュ）と 4 分岐診断",
    "  config show | set               マネージャ設定と unity-accelerator.cfg の確認・更新",
    "  cache status | clear            キャッシュ容量確認・全削除（clear はサービス停止中のみ）",
    "  editor-prefs status|apply|disable  Unity グローバル Cache Server 設定と取り込み結果キャッシュ上書き（ユーザー環境変数）の確認・適用・解除",
    "  install plan                    公式インストーラ導入とサービス自動起動の手順生成（読み取り専用）",
    "",
    "共通オプション: --home <dir>  --json  --dry-run",
  ].join("\n");
}

function formatImportResultCaching(s) {
  if (!s.supported) return s.reason;
  return `${s.name}=${s.value ?? "(未設定)"}${s.enabled ? "" : "（未反映）"} [${s.location}]`;
}

function formatService(service) {
  if (!service.supported) return null;
  return service.installed
    ? `登録あり (running=${service.running}, start=${service.startType}${service.persistDir ? `, persist=${service.persistDir}` : ""})`
    : "未登録";
}

function formatServer(server) {
  const health = server.health ? `, agent-health=${server.health.statusCode}` : "";
  return `${server.running ? "待ち受け中" : "応答なし"} (${server.endpoint}${health})`;
}

function emit(data, opts, renderText) {
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(renderText(data));
  }
}

function readAcceleratorConfig(config) {
  const cfgPath = acceleratorCfgPath(config);
  return existsSync(cfgPath) ? readJsonStrict(cfgPath) : null;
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
    const acceleratorConfig = readAcceleratorConfig(config);
    const binary = detectInstalledBinary(config.binaryPath);
    const service = inspectWindowsService();
    const server = await getServerStatus(config);
    const editorPrefs = readGlobalCacheServerSettings(resolveRegistryBackend());
    const importResultCaching = readImportResultCaching(resolveUserEnvBackend());
    const cache = await getCacheStatus(config);
    const diagnosis = diagnoseSetupState({
      config,
      managerConfigExists,
      acceleratorConfig,
      binary,
      service,
      server,
      editorPrefs,
      importResultCaching,
    });
    const payload = {
      paths: { home: paths.home },
      config,
      warnings,
      binary,
      service,
      server,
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
        d.service.supported ? `Windows サービス (${d.service.serviceName}): ${formatService(d.service)}` : null,
        `サーバー: ${formatServer(d.server)}`,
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
      const accCfg = readAcceleratorConfig(config);
      const payload = {
        managerConfigPath: paths.managerConfigPath,
        managerConfigExists: exists,
        acceleratorConfigPath: acceleratorCfgPath(config),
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
      // 別 --persist で運用中のサービスは共有・別運用の可能性があるため、その cfg を既定では書き換えない。
      const service = inspectWindowsService();
      const { config: current } = loadManagerConfig(homeDir);
      if (isForeignServicePersist(service, current) && !opts.force) {
        const blocked = {
          blocked: true,
          conflict: "external-service-persist",
          dryRun: Boolean(opts.dryRun),
          service,
          reason:
            `Windows サービス "${service.serviceName}" は管理先と別の --persist（${service.persistDir}）で運用中のため設定を書き換えません` +
            `（管理先: ${current.persistDir}。そのサービスを管理下へ移す場合だけ --persist-dir と --force を指定してください）。`,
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

      const saved = saveManagerAndAcceleratorConfig(homeDir, patch, {
        dryRun: Boolean(opts.dryRun),
        allowNonLoopback: Boolean(opts.allowNonLoopback),
      });
      // サービスは cfg を起動時にしか読まない。
      const restartRequired = Boolean(saved.acceleratorConfigChanged && service.supported && service.running);
      const res = {
        ...saved,
        service,
        restartRequired,
        restartCommand: restartRequired ? serviceRestartCommand(service.serviceName) : null,
      };
      emit(res, opts, (d) =>
        [
          d.dryRun ? "[dry-run] 設定は書き込んでいません。" : "設定を更新しました。",
          `manager.json: ${d.managerConfigPath}`,
          `unity-accelerator.cfg: ${d.acceleratorConfigPath} (${d.acceleratorConfigChanged ? "変更あり" : "変更なし"})`,
          `エンドポイント: ${d.config.host}:${d.config.port} (HTTP: ${d.config.httpPort})`,
          `キャッシュ先: ${d.config.cacheDir}`,
          `上限 / 退避目標: ${formatBytes(d.config.maxCacheBytes)} / ${formatBytes(d.config.evictUntilBytes)}`,
          ...(d.restartRequired
            ? [`サービスへ反映するには管理者 PowerShell で ${d.restartCommand} を実行してください。`]
            : []),
          ...(d.warnings.length ? ["警告:", ...d.warnings.map((w) => `  - ${w}`)] : []),
        ].join("\n")
      );
      return 0;
    }

    throw new Error(`不明な config サブコマンドです: ${sub}（使用可能: show / set）`);
  }

  if (cmd === "cache") {
    const { config } = loadManagerConfig(homeDir);
    if (sub === "status" || !sub) {
      const res = await getCacheStatus(config);
      emit(res, opts, (d) =>
        [
          `キャッシュ先: ${d.cacheDir} (${d.exists ? "存在" : "未作成"})`,
          `使用量: ${d.usedFormatted} / ${d.maxFormatted} (${d.usagePercent}%, 残り ${d.remainingFormatted})`,
          `ファイル数: ${d.fileCount}${d.largestFile ? ` (最大: ${d.largestFile.formatted})` : ""}`,
          `退避目標: ${d.evictUntilFormatted}（ヘッドルーム ${d.evictionHeadroomFormatted} / 4.17 GiB 単一アーティファクト許容: ${d.headroomFits417GbArtifact ? "OK" : "不足注意"}）`,
          `サーバー: ${d.serverRunning ? "待ち受け中" : "応答なし"}`,
        ].join("\n")
      );
      return 0;
    }
    if (sub === "clear") {
      const res = await clearCache(config, { dryRun: Boolean(opts.dryRun), service: inspectWindowsService() });
      emit(res, opts, (d) =>
        d.blocked
          ? `中止: ${d.reason}`
          : d.message
            ? d.message
            : `${d.dryRun ? "[dry-run] " : ""}キャッシュ削除: ${d.reclaimedFormatted} (${d.removedFileCount ?? 0} ファイル)`
      );
      return res.blocked ? 2 : 0;
    }
    throw new Error(`不明な cache サブコマンドです: ${sub}（使用可能: status / clear）`);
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
    const { config, exists: managerConfigExists } = loadManagerConfig(homeDir);
    const plan = buildInstallPlan(config, { installDir: opts.installDir });
    const diagnosis = diagnoseSetupState({
      config,
      managerConfigExists,
      acceleratorConfig: readAcceleratorConfig(config),
      binary: plan.binary,
      service: plan.service,
      server: await getServerStatus(config),
      editorPrefs: readGlobalCacheServerSettings(resolveRegistryBackend()),
      importResultCaching: readImportResultCaching(resolveUserEnvBackend()),
    });
    const res = { ...plan, diagnosis };
    emit(res, opts, (d) =>
      [
        `診断: ${d.diagnosis.state} — ${d.diagnosis.summary}`,
        ...d.diagnosis.conflicts.map((c) => `  [競合] ${c.detail}`),
        `公式インストーラ: ${d.installerVersion} (${d.releaseDate})`,
        `バイナリ状態: ${d.binary.found ? `導入済み (${d.binary.path})` : `未導入 (${d.binary.path})`}`,
        d.service.supported ? `Windows サービス: ${formatService(d.service)}` : null,
        "",
        "導入手順:",
        ...d.steps.flatMap((s) => [`  ${s.step}. ${s.title}`, `     ${s.command}`, ...(s.note ? [`     ※ ${s.note}`] : [])]),
      ]
        .filter((x) => x !== null)
        .join("\n")
    );
    return 0;
  }

  throw new Error(`不明なコマンドです: ${cmd}`);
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
