// browser-worker/egress-proxy.mjs - 本地受控出站代理（零第三方依赖）
// 职责：公网模式下 Chromium 的所有 HTTP/CONNECT 请求都经此代理转发。
// 安全不变量：
//   - 仅允许 http/https；拒绝 userinfo；目标必须经 resolveOutbound 全量 DNS 校验为非私网/非保留地址；
//   - TCP 连接固定到校验通过的 IP（pinned IP），绝不把域名交给系统二次解析（防 DNS rebinding）；
//   - 每跳重定向/子资源请求都是一次新的代理请求，各自独立校验；
//   - 代理只监听 127.0.0.1 随机端口，不对外暴露。
import http from "node:http";
import net from "node:net";
import { resolveOutbound } from "../lib/core/outbound-http.js";

const HOP_BY_HOP = new Set([
  "connection", "proxy-connection", "keep-alive", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
]);

function filterHeaders(headers, targetHost) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out.host = targetHost;
  out.connection = "close";
  return out;
}

function rejectSocket(sock, code, text) {
  const body = `${text}\n`;
  try {
    sock.write(`HTTP/1.1 ${code} Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    sock.end();
  } catch {}
  setTimeout(() => { try { sock.destroy(); } catch {} }, 500);
}

function defaultConnectTcp(port, ip, timeoutMs) {
  const sock = net.connect({ host: ip, port });
  const timer = setTimeout(() => sock.destroy(new Error("上游连接超时")), timeoutMs);
  const clear = () => clearTimeout(timer);
  sock.once("connect", clear);
  sock.once("error", clear);
  sock.once("close", clear);
  return sock;
}

/**
 * 启动出站代理。
 * @param {object} opts 测试可注入 lookup / connectTcp；生产全部走默认实现
 * @returns {Promise<{port:number, url:string, close:()=>Promise<void>}>}
 */
export async function startEgressProxy(opts = {}) {
  const lookup = opts.lookup; // undefined 时 resolveOutbound 用默认 dns.promises.lookup
  const connectTcp = opts.connectTcp || ((port, ip) => defaultConnectTcp(port, ip, opts.connectTimeoutMs || 10000));
  const idleMs = opts.idleTimeoutMs || 60000;
  const sockets = new Set();

  function track(sock) {
    sockets.add(sock);
    sock.setTimeout(idleMs, () => sock.destroy());
    sock.once("close", () => sockets.delete(sock));
  }

  function denyHttp(res, code, message) {
    const body = message + "\n";
    res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(body), Connection: "close" });
    res.end(body);
  }

  async function handleHttp(req, res) {
    let resolved;
    try {
      if (!/^https?:\/\//i.test(String(req.url || ""))) throw new Error("非绝对 URL");
      const u = new URL(req.url);
      if (u.username || u.password) throw new Error("禁止 userinfo");
      resolved = await resolveOutbound(u.href, lookup);
    } catch {
      return denyHttp(res, 403, "目标地址属于内网/保留地址或不受支持，已拒绝");
    }
    const { port, pinned, url } = resolved;
    const headers = filterHeaders(req.headers, url.host);
    // 注意：Node 的 http.request 与 new Agent(opts) 都不读取顶层 opts.createConnection，
    // 必须覆盖 Agent 实例的 createConnection 方法，确保 TCP 直连已校验的 pinned IP（不二次解析域名）。
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => connectTcp(port, pinned);
    const upReq = http.request({
      host: pinned, port, method: req.method, path: url.pathname + url.search, headers,
      agent,
    }, (upRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders[k] = v;
      }
      outHeaders.connection = "close";
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
      upRes.on("end", () => { try { agent.destroy(); } catch {} });
    });
    agent.on("error", () => {});
    upReq.on("error", () => { try { agent.destroy(); } catch {} denyHttp(res, 502, "上游请求失败"); });
    req.on("aborted", () => upReq.destroy());
    req.pipe(upReq);
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => denyHttp(res, 502, "代理处理失败"));
  });

  server.on("connect", async (req, clientSocket, head) => {
    track(clientSocket);
    clientSocket.on("error", () => clientSocket.destroy());
    try {
      const u = new URL("http://" + String(req.url || ""));
      const port = u.port ? Number(u.port) : 443;
      if (u.username || u.password || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("authority 非法");
      u.port = String(port);
      const resolved = await resolveOutbound(u.href, lookup);
      const up = connectTcp(resolved.port, resolved.pinned);
      track(up);
      up.on("error", () => {
        rejectSocket(clientSocket, 502, "上游连接失败");
      });
      up.once("connect", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: tools-center-egress\r\n\r\n");
        if (head && head.length) up.write(head);
        clientSocket.pipe(up).pipe(clientSocket);
      });
    } catch {
      rejectSocket(clientSocket, 403, "目标地址属于内网/保留地址，已拒绝");
    }
  });

  server.on("upgrade", async (req, clientSocket, head) => {
    track(clientSocket);
    clientSocket.on("error", () => clientSocket.destroy());
    try {
      if (!/^https?:\/\//i.test(String(req.url || ""))) throw new Error("非 http 代理 Upgrade");
      const u = new URL(req.url);
      if (u.username || u.password) throw new Error("禁止 userinfo");
      const resolved = await resolveOutbound(u.href, lookup);
      const up = connectTcp(resolved.port, resolved.pinned);
      track(up);
      up.on("error", () => { try { clientSocket.destroy(); } catch {} });
      up.once("connect", () => {
        const lines = [`${req.method} ${u.pathname + u.search} HTTP/1.1`];
        const hdrs = { ...req.headers, host: resolved.url.host };
        for (const [k, v] of Object.entries(hdrs)) {
          if (k.toLowerCase() === "proxy-authorization") continue;
          if (Array.isArray(v)) for (const item of v) lines.push(`${k}: ${item}`);
          else lines.push(`${k}: ${v}`);
        }
        up.write(lines.join("\r\n") + "\r\n\r\n");
        if (head && head.length) up.write(head);
        clientSocket.pipe(up).pipe(clientSocket);
      });
    } catch {
      rejectSocket(clientSocket, 403, "目标地址属于内网/保留地址，已拒绝");
    }
  });

  server.on("connection", (sock) => { track(sock); });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      for (const s of sockets) { try { s.destroy(); } catch {} }
      server.close(() => resolve());
    }),
  };
}
