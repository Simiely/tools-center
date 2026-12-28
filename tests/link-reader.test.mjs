import test from "node:test";
import assert from "node:assert/strict";
import { createLinkReaderServer } from "../templates/link-reader/server.mjs";

async function startWithMock(browserMock) {
  const server = createLinkReaderServer({ browserFactory: async () => browserMock });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test("link-reader /health 与根路径说明页可用", async (t) => {
  const mock = { open: async () => ({}), text: async () => ({}), close: async () => ({}) };
  const s = await startWithMock(mock);
  try {
    const h = await (await fetch(s.base + "/health")).json();
    assert.equal(h.ok, true);
    const home = await fetch(s.base + "/");
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type") || "", /text\/html/);
  } finally { await s.close(); }
});

test("link-reader 参数与内网前置拒绝：不合法的 url 绝不进入浏览器", async (t) => {
  let openCalls = 0;
  const mock = { open: async () => { openCalls++; return { pageId: "p1" }; }, text: async () => ({ text: "x" }), close: async () => ({}) };
  const s = await startWithMock(mock);
  try {
    for (const target of [null, "not-a-url", "file:///etc/passwd", "javascript:alert(1)", "http://localhost:2626/api", "http://127.0.0.1:80/x", "http://10.0.0.1/", "http://169.254.169.254/latest", "http://user:pass@example.com/"]) {
      const u = s.base + "/read" + (target ? "?url=" + encodeURIComponent(target) : "");
      const r = await fetch(u);
      assert.ok(r.status === 400 || r.status === 403, `${target} 应拒绝，实得 ${r.status}`);
      const j = await r.json();
      assert.equal(j.ok, false);
    }
    assert.equal(openCalls, 0);
  } finally { await s.close(); }
});

test("link-reader 公网深读：open→text→finally close，支持 max 截断与元信息", async () => {
  const calls = [];
  const longText = "字".repeat(500);
  const mock = {
    open: async (url) => { calls.push(["open", url]); return { pageId: "p9", title: "示例标题", url, origin: new URL(url).origin }; },
    text: async (id) => { calls.push(["text", id]); return { text: longText, truncated: false, url: "https://example.com/final" }; },
    close: async (id) => { calls.push(["close", id]); return { closed: true }; },
  };
  const s = await startWithMock(mock);
  try {
    const r = await fetch(s.base + "/read?settle=0&max=100&url=" + encodeURIComponent("https://example.com/article"));
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.title, "示例标题");
    assert.equal(j.finalUrl || j.url, "https://example.com/final");
    assert.equal(j.text.length, 100);
    assert.equal(j.truncated, true);
    assert.deepEqual(calls, [["open", "https://example.com/article"], ["text", "p9"], ["close", "p9"]]);
  } finally { await s.close(); }
});

test("link-reader 失败路径也 close 页面，并映射 scope_denied/origin_denied/超时状态码", async () => {
  const closed = [];
  let nextErr = Object.assign(new Error("当前授权不包含 text"), { code: "scope_denied", status: 403 });
  const mock = {
    open: async () => ({ pageId: "pX", title: "", url: "https://example.com", origin: "https://example.com" }),
    text: async () => { throw nextErr; },
    close: async (id) => { closed.push(id); return { closed: true }; },
  };
  const s = await startWithMock(mock);
  try {
    let r = await fetch(s.base + "/read?settle=0&url=https://example.com");
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, "scope_denied");

    nextErr = Object.assign(new Error("目标 origin 不在白名单"), { code: "origin_denied", status: 403 });
    r = await fetch(s.base + "/read?settle=0&url=https://example.com");
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, "origin_denied");

    nextErr = Object.assign(new Error("browser_timeout"), { code: "browser_timeout" });
    r = await fetch(s.base + "/read?settle=0&url=https://example.com");
    assert.equal(r.status, 504);
    assert.deepEqual(closed, ["pX", "pX", "pX"]);
  } finally { await s.close(); }
});
