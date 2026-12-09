// 稼働中の Unity Accelerator への到達確認（読み取り専用）。
//
// 起動・停止は Windows サービス "UnityAccelerator" が受け持つ。本ツールは待ち受けとヘルスを見るだけで、
// プロセスを起こしたり止めたりしない。
//
// 依存なし（Node 標準のみ）。

import http from "node:http";
import net from "node:net";

/** TCP ポートが接続を受け付けるかを確認する。 */
export function defaultProbeTcp(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** HTTP GET して { ok, statusCode, body } を返す（到達できなければ null）。 */
export function httpGet(host, port, path, { timeoutMs = 1000, maxBytes = 512_000 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (body.length < maxBytes) body += chunk;
      });
      res.on("end", () => {
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode, body });
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

/** /api/agent-health を照会する（JSON なら解釈して返す）。 */
export async function defaultProbeAgentHealth(host, httpPort, timeoutMs = 1000) {
  const res = await httpGet(host, httpPort, "/api/agent-health", { timeoutMs });
  if (!res) return null;
  let body;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = res.body.trim() || null;
  }
  return { ok: res.ok, statusCode: res.statusCode, body };
}

/** 待ち受けとヘルスの状態。running は TCP が開いていること。 */
export async function getServerStatus(config, deps = {}) {
  const probeTcp = deps.probeTcp || defaultProbeTcp;
  const probeHealth = deps.probeHealth || defaultProbeAgentHealth;
  const tcpOpen = await probeTcp(config.host, config.port);
  const health = tcpOpen ? await probeHealth(config.host, config.httpPort) : null;
  return {
    running: tcpOpen,
    tcpOpen,
    health,
    endpoint: `${config.host}:${config.port}`,
    httpUrl: `http://${config.host}:${config.httpPort}`,
  };
}
