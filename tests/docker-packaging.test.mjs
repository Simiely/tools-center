// tests/docker-packaging.test.mjs - 镜像打包边界：AI 接入规范必须随镜像发布
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUIDE_REL = "docs/AI接口.md";

const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
const dockerignore = fs.readFileSync(path.join(ROOT, ".dockerignore"), "utf8");
const ignoreLines = dockerignore.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

test("Dockerfile 显式复制 AI 接入规范并做非空构建期自检", () => {
  assert.ok(
    dockerfile.includes(`COPY ${GUIDE_REL} ./${GUIDE_REL}`),
    "Dockerfile 必须显式复制 docs/AI接口.md"
  );
  assert.ok(
    dockerfile.includes(`RUN test -s ./${GUIDE_REL}`),
    "Dockerfile 必须校验镜像内接入规范非空，缺失时让 CI 构建失败"
  );
});

test(".dockerignore 只放行 AI 接入规范，且放行规则在排除规则之后", () => {
  const excludeIdx = ignoreLines.lastIndexOf("docs/*");
  const includeIdx = ignoreLines.indexOf(`!${GUIDE_REL}`);
  assert.ok(excludeIdx >= 0, ".dockerignore 应使用 docs/* 排除其余文档");
  assert.ok(includeIdx > excludeIdx, "!docs/AI接口.md 必须排在 docs/* 之后（最后匹配行生效）");
  assert.ok(!ignoreLines.includes("docs/"), "不得用整个 docs/ 排除，否则规范文件无法进入构建上下文");

  const guide = fs.readFileSync(path.join(ROOT, GUIDE_REL), "utf8");
  assert.ok(guide.trim().length > 0, "仓库内 docs/AI接口.md 不能为空");
  assert.ok(guide.includes("deploy_tool") && guide.includes("POST {BASE}/mcp"), "接入规范内容应为完整正文而非占位文本");
});