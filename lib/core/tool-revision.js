// lib/core/tool-revision.js - 工具代码版本号（内容寻址，不依赖 git）
// 只覆盖“程序文件 + 声明/manifest”，排除运行数据与临时垃圾；用于 AI 写操作的乐观并发控制。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { classifyDirFiles } from "./data-classify.js";

/**
 * 计算工具目录的稳定版本号。
 * @param {string} dir 工具目录
 * @param {string[]} [declared] 工具声明的 dataFiles glob
 * @returns {string|null} "sha256:<hex>"；目录不存在返回 null
 */
export function toolRevision(dir, declared = []) {
  if (!dir || !fs.existsSync(dir)) return null;
  let cls;
  try { cls = classifyDirFiles(dir, declared); } catch { return null; }
  const excluded = new Set();
  for (const f of cls.data) excluded.add(f.rel);
  for (const f of cls.junk) excluded.add(f.rel);

  const entries = [];
  const walk = (cur, rel) => {
    let names;
    try { names = fs.readdirSync(cur).sort(); } catch { return; }
    for (const name of names) {
      if (name === ".git" || name === "node_modules") continue;
      const full = path.join(cur, name);
      const relPath = rel ? rel + "/" + name : name;
      if (excluded.has(relPath)) continue;
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) {
        let link = "";
        try { link = fs.readlinkSync(full); } catch {}
        entries.push({ rel: relPath, link });
        continue;
      }
      if (st.isDirectory()) { walk(full, relPath); continue; }
      if (!st.isFile()) continue;
      entries.push({ rel: relPath, full, size: st.size });
    }
  };
  walk(dir, "");
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = crypto.createHash("sha256");
  for (const f of entries) {
    h.update(f.rel);
    h.update("\0");
    if (f.link !== undefined) {
      h.update("link:");
      h.update(f.link);
    } else {
      h.update(String(f.size));
      h.update("\0");
      // 读文件内容参与哈希；读失败时用标记区分，避免误判为相同版本
      try { h.update(fs.readFileSync(f.full)); }
      catch { h.update("<unreadable>"); }
    }
    h.update("\n");
  }
  return "sha256:" + h.digest("hex");
}

/** 工具对象（registry 规格）的版本号；缺失目录返回 null */
export function revisionOfTool(tool) {
  if (!tool || !tool.dir) return null;
  return toolRevision(tool.dir, Array.isArray(tool.dataFiles) ? tool.dataFiles : []);
}
