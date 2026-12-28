// tests/browser-egress-proxy.test.mjs - 出站公网代理 SSRF 边界测试
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { startEgressProxy } from "../browser-worker/egress-proxy.mjs";

const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch {}
  }
});

async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  cleanups.push(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  return port;
}

function proxyHttpGet(proxyPort, absoluteUrl) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: proxyPort, method: "GET", path: absoluteUrl,
      headers: { Host: new URL(absoluteUrl).host },
      timeout: 5000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
    req.end();
  });
}

function proxyConnect(proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, "127.0.0.1");
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { s.destroy(); reject(new Error("CONNECT timeout: " + authority)); }, 5000);
    s.on("connect", () => s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx >= 0) {
        clearTimeout(timer);
        const status = parseInt(buf.toString("latin1").split(" ")[1], 10);
        resolve({ status, socket: s, rest: buf.subarray(idx + 4) });
      }
    });
    s.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// 本地真实回环上游（模拟内网服务）：任何经过代理访问到它的请求都视为泄露
let secretHits = 0;
const internalServer = http.createServer((req, res) => {
  secretHits++;
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("INTERNAL_SECRET");
});

test("代理拒绝字面内网/回环/链路本地/CGNAT/IPv6 保留地址（HTTP 与 CONNECT 双通道）", async () => {
  const internalPort = await listen(internalServer);
  const proxy = await startEgressProxy();
  cleanups.push(proxy.close);

  const badUrls = [
    `http://127.0.0.1:${internalPort}/secret`,
    "http://192.168.2.1:2626/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.1.2/",
    "http://[::1]:8080/",
    "http://[fe80::1]/",
    "http://[fd12::1]/",
    "http://0x7f000001/",
    "http://2130706433/",
    "file:///etc/passwd",
  ];
  for (const u of badUrls) {
    const r = await proxyHttpGet(proxy.port, u);
    assert.equal(r.status, 403, `HTTP 应拒绝 ${u}，实得 ${r.status}`);
    assert.ok(!r.body.includes("INTERNAL_SECRET"), `不得泄露内网正文: ${u}`);
  }
  assert.equal(secretHits, 0, "内网上游不得收到任何经代理发来的请求");

  const badAuth = ["127.0.0.1:8080", "192.168.2.1:2626", "169.254.169.254:80", "[::1]:443", "10.1.2.3:80"];
  for (const a of badAuth) {
    const r = await proxyConnect(proxy.port, a);
    assert.equal(r.status, 403, `CONNECT 应拒绝 ${a}，实得 ${r.status}`);
    r.socket.destroy();
  }
});

test("代理校验 DNS 全部解析结果：混合私网答案拒绝；通过时按已验证 IP 固定连接（防重绑定）", async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("PUBLIC_OK:" + req.url);
  });
  const upPort = await listen(upstream);

  const connectCalls = [];
  const proxy = await startEgressProxy({
    lookup: async (host) => {
      if (host === "mixed.test") return [{ address: "93.184.216.34", family: 4 }, { address: "192.168.2.1", family: 4 }];
      if (host === "internal-dns.test") return [{ address: "172.22.0.3", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    },
    // 测试桩：验证收到的已是公网 IP 字面量后，将底层 TCP 指到本地测试上游，不发起真实外网连接
    connectTcp: (port, ip) => {
      connectCalls.push({ port, ip });
      return net.connect(upPort, "127.0.0.1");
    },
  });
  cleanups.push(proxy.close);

  assert.equal((await proxyHttpGet(proxy.port, "http://mixed.test/page")).status, 403);
  assert.equal((await proxyHttpGet(proxy.port, "http://internal-dns.test/page")).status, 403);
  assert.equal(hits, 0, "解析到私网的域名不得打到上游");
  assert.equal(connectCalls.length, 0, "解析被拒时不得发起任何 TCP 连接");

  const ok = await proxyHttpGet(proxy.port, "http://public.test/hello?a=1");
  assert.equal(ok.status, 200, ok.body);
  assert.equal(ok.body, "PUBLIC_OK:/hello?a=1");
  assert.deepEqual(connectCalls.at(-1), { port: 80, ip: "93.184.216.34" }, "代理必须连接校验过的 IP，而不是把域名交给系统二次解析");

  // CONNECT 隧道：公网放行 + 数据透传
  const conn = await proxyConnect(proxy.port, "public.test:443");
  assert.equal(conn.status, 200);
  assert.ok(connectCalls.some((c) => c.port === 443 && c.ip === "93.184.216.34"));
  conn.socket.destroy();

  const mixedConn = await proxyConnect(proxy.port, "mixed.test:443");
  assert.equal(mixedConn.status, 403);
  mixedConn.socket.destroy();
});
