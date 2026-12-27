// tests/manifest.test.mjs - manifest 解析测试(V1/V2 兼容)
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeManifest } from "../lib/core/manifest.js";

test("V2 manifest:runtime+entry → cmd 数组", () => {
  const m = normalizeManifest({ id: "demo", name: "Demo", runtime: "node", entry: "server.mjs", port: 8150 }, "x");
  assert.equal(m.id, "demo");
  assert.equal(m.type, "app");
  assert.deepEqual(m.cmd, ["node", "server.mjs", "8150"]);
  assert.equal(m.runtime, "node");
});

test("V2 manifest:link 型", () => {
  const m = normalizeManifest({ id: "l", name: "L", type: "link", url: "http://example.com" }, "x");
  assert.equal(m.type, "link");
  assert.equal(m.linkUrl, "http://example.com");
});

test("V1 tool.json:cmd 原样保留,capabilities 为空", () => {
  const m = normalizeManifest({ id: "v1", name: "V1", type: "app", cmd: ["node", "s.mjs", "8101"], port: 8101 }, "x");
  assert.deepEqual(m.cmd, ["node", "s.mjs", "8101"]);
  assert.deepEqual(m.capabilities, []);
});

test("未知能力被标记 unknownCaps 但不阻止（旧 browser 需拆分为 scope）", () => {
  const m = normalizeManifest({ id: "x", name: "X", capabilities: ["browser:read", "foo"] }, "x");
  assert.deepEqual(m.capabilities, ["browser:read", "foo"]);
  assert.deepEqual(m.unknownCaps, ["foo"]);
  const legacy = normalizeManifest({ id: "y", name: "Y", capabilities: ["browser"] }, "y");
  assert.deepEqual(legacy.unknownCaps, ["browser"], "旧 browser 不再是合法能力声明");
});

test("V2 manifest:ai 只读数据源声明原样保留（不丢弃、交给 lib/ai 校验）", () => {
  const ai = { version: 1, read: [{ id: "metrics", title: "指标", path: "/api/metrics", format: "json" }] };
  const m = normalizeManifest({ id: "x", name: "X", runtime: "node", entry: "server.mjs", port: 8151, ai }, "x");
  assert.deepEqual(m.ai, ai);
  const bad = normalizeManifest({ id: "y", name: "Y", ai: { version: 9 } }, "y");
  assert.deepEqual(bad.ai, { version: 9 }, "非法 ai 也应保留给 catalog 做 fail-closed 诊断");
  const none = normalizeManifest({ id: "z", name: "Z" }, "z");
  assert.equal(none.ai, undefined);
});

test("缺省字段有默认值", () => {
  const m = normalizeManifest({}, "fallback");
  assert.equal(m.name, "fallback");
  assert.equal(m.group, "其他");
  assert.equal(m.restart, "always");
});
