#!/usr/bin/env node
/**
 * Gitee Release 原子发布脚本（供 CI 或本地手动执行）。
 *
 * 流程：
 * 1. 确保 tag 已推到 Gitee（Gitee 创建 Release 需要远端 tag 存在）。
 * 2. 创建/重置为 `prerelease: true` 草稿（此时客户端的 `!prerelease` 过滤不会提前命中半成品）。
 * 3. 清理该 Release 旧附件，逐个上传安装包、`.sig`、`latest.json`、`SHA256SUMS.txt`。
 * 4. PATCH 为 `prerelease: false` 正式对外发布，并回读 `attach_files` 核对完整性。
 * 5. 按 `GITEE_KEEP_RELEASES`（默认 5）清理更早的历史 Release，控制仓库 1GB 附件总量配额。
 *
 * 环境变量：
 * - `GITEE_TOKEN`：Gitee 私人令牌（projects 权限）。未设置时打印跳过提示并退出 0。
 * - `GITEE_REPO`：`owner/repo`，默认 `zhun-xi/ai-bulter`。
 * - `RELEASE_TAG`：如 `v0.1.0`（未传时从 `app/src-tauri/tauri.conf.json` 读取并补 `v` 前缀）。
 * - `RELEASE_TITLE` / `RELEASE_NOTES_FILE`：标题与更新说明（可选）。
 * - `ARTIFACTS_DIR`：产物目录，默认 `dist_release`。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_BASE = "https://gitee.com/api/v5";

function arg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

const token = (process.env.GITEE_TOKEN || "").trim();
if (!token) {
  console.log("未配置 GITEE_TOKEN，跳过 Gitee 自动发布（GitHub Release 不受影响）。");
  process.exit(0);
}

const conf = JSON.parse(
  fs.readFileSync(path.join(ROOT, "app", "src-tauri", "tauri.conf.json"), "utf8"),
);
const tag = process.env.RELEASE_TAG || arg("--tag", `v${conf.version}`);
const normalizedTag = tag.startsWith("v") ? tag : `v${tag}`;
const giteeRepo = process.env.GITEE_REPO || "zhun-xi/ai-bulter";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(giteeRepo)) {
  throw new Error(`GITEE_REPO 格式无效：${giteeRepo}`);
}
const title = process.env.RELEASE_TITLE || `AI-Bulter ${normalizedTag}`;
const notesFile = process.env.RELEASE_NOTES_FILE || path.join(arg("--out", path.join(ROOT, "dist_release")), "RELEASE_NOTES.md");
const body = fs.existsSync(notesFile)
  ? fs.readFileSync(notesFile, "utf8")
  : `AI-Bulter ${normalizedTag} 正式版本。\n\n附件包含 Windows NSIS 安装包与 Android arm64 APK 及对应 Minisign .sig 签名。`;
const outDir = path.resolve(arg("--out", path.join(ROOT, "dist_release")));
const keepReleases = Math.max(1, Number(process.env.GITEE_KEEP_RELEASES || 5));

const AUTH_QUERY = `access_token=${encodeURIComponent(token)}`;

async function apiRequest(method, endpoint, { form, jsonBody, isUpload = false } = {}) {
  const sep = endpoint.includes("?") ? "&" : "?";
  const url = `${API_BASE}${endpoint}${sep}${AUTH_QUERY}`;
  let payload;
  const headers = {};
  if (jsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(jsonBody);
  } else if (form instanceof FormData) {
    payload = form; // Node fetch 自动带 multipart boundary
  } else if (form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(form).toString();
  }

  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Gitee 偶尔在网关层返回 HTML 错误页
  }
  if (!res.ok) {
    const snippet = data ? JSON.stringify(data) : text.slice(0, 300);
    const err = new Error(`Gitee API ${method} ${endpoint} 失败（HTTP ${res.status}）：${snippet}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function ensureTagPushed() {
  const remoteUrl = `https://oauth2:${token}@gitee.com/${giteeRepo}.git`;
  const publicUrl = `https://gitee.com/${giteeRepo}.git`;
  let remoteRefs = "";
  try {
    remoteRefs = execFileSync("git", ["ls-remote", publicUrl, `refs/tags/${normalizedTag}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(`读取 Gitee 仓库 tag 失败，请确认 Gitee 仓库 ${giteeRepo} 已存在且令牌有权限：${error.message}`);
  }
  if (remoteRefs) {
    console.log(`✔ Gitee 远端已存在 tag ${normalizedTag}`);
    return;
  }
  console.log(`==> 推送 tag ${normalizedTag} 到 Gitee`);
  execFileSync("git", ["push", remoteUrl, `refs/tags/${normalizedTag}:refs/tags/${normalizedTag}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  // push 成功后 token 不会写入仓库 config（直接指定了 URL 参数）。
}

async function findExistingRelease() {
  try {
    return await apiRequest("GET", `/repos/${giteeRepo}/releases/tags/${encodeURIComponent(normalizedTag)}`);
  } catch (error) {
    if (error.status === 404) return null;
    // Gitee 部分仓库按 tag 查接口返回 404 以外的状态，退回列表查找
    const list = await apiRequest("GET", `/repos/${giteeRepo}/releases?direction=desc&per_page=50`).catch(() => []);
    return Array.isArray(list) ? list.find((item) => item.tag_name === normalizedTag) || null : null;
  }
}

async function main() {
  ensureTagPushed();

  let release = await findExistingRelease();
  if (!release) {
    release = await apiRequest("POST", `/repos/${giteeRepo}/releases`, {
      form: {
        tag_name: normalizedTag,
        name: title,
        body,
        prerelease: "true",
      },
    });
    console.log(`✔ 已创建 Gitee 预发布草稿 #${release.id}（上传期间不对外暴露为最新版）`);
  } else {
    release = await apiRequest("PATCH", `/repos/${giteeRepo}/releases/${release.id}`, {
      form: { name: title, body, prerelease: "true" },
    });
    console.log(`✔ 复用已有 Gitee Release #${release.id}，先切回预发布状态`);
  }

  // 删除旧附件，保证重跑时内容干净
  const existingFiles = await apiRequest("GET", `/repos/${giteeRepo}/releases/${release.id}/attach_files?per_page=100`).catch(() => []);
  if (Array.isArray(existingFiles)) {
    for (const item of existingFiles) {
      if (item && item.id) {
        await apiRequest("DELETE", `/repos/${giteeRepo}/releases/${release.id}/attach_files/${item.id}`).catch(() => undefined);
      }
    }
  }

  const files = fs
    .readdirSync(outDir)
    .filter((name) => /\.(exe|exe\.sig|apk|apk\.sig|json)$|^SHA256SUMS\.txt$/.test(name))
    .sort();
  if (files.length === 0) {
    throw new Error(`${outDir} 中没有可上传的 Release 产物`);
  }

  for (const name of files) {
    const filePath = path.join(outDir, name);
    const size = fs.statSync(filePath).size;
    if (size > 100 * 1024 * 1024) {
      throw new Error(`文件 ${name} 超过 Gitee 单附件 100MB 上限（当前 ${(size / 1024 / 1024).toFixed(1)}MB）`);
    }
    const blob = new Blob([fs.readFileSync(filePath)]);
    const form = new FormData();
    form.append("file", blob, name);
    const uploaded = await apiRequest("POST", `/repos/${giteeRepo}/releases/${release.id}/attach_files`, { form });
    if (!uploaded || !uploaded.name) {
      throw new Error(`附件 ${name} 上传返回异常`);
    }
    if (typeof uploaded.size === "number" && Number(uploaded.size) !== size) {
      throw new Error(`附件 ${name} 上传大小不一致（期望 ${size}，远端 ${uploaded.size}）`);
    }
    console.log(`  ↑ ${name}（${(size / 1024 / 1024).toFixed(2)} MB）`);
  }

  // 全部附件就绪后才转为正式版（原子发布）
  release = await apiRequest("PATCH", `/repos/${giteeRepo}/releases/${release.id}`, {
    form: { prerelease: "false" },
  });
  if (release.prerelease !== false) {
    throw new Error("Gitee Release 转为正式版失败（prerelease 仍为 true）");
  }

  const finalFiles = await apiRequest("GET", `/repos/${giteeRepo}/releases/${release.id}/attach_files?per_page=100`);
  const uploadedNames = new Set((finalFiles || []).map((item) => item.name));
  for (const name of files) {
    if (!uploadedNames.has(name)) {
      throw new Error(`发布校验未在 Gitee 附件列表中找到 ${name}`);
    }
  }
  console.log(`✔ Gitee 正式 Release 发布完成：${release.html_url || `https://gitee.com/${giteeRepo}/releases`}`);

  // 清理旧 Release，避免总附件体积撞 1GB 配额
  const all = await apiRequest("GET", `/repos/${giteeRepo}/releases?direction=desc&per_page=100`).catch(() => []);
  if (Array.isArray(all) && all.length > keepReleases) {
    const stale = all.slice(keepReleases).filter((item) => item.id !== release.id);
    for (const item of stale) {
      await apiRequest("DELETE", `/repos/${giteeRepo}/releases/${item.id}`)
        .then(() => console.log(`  ↺ 已清理历史 Release ${item.tag_name}（#${item.id}）`))
        .catch((err) => console.warn(`  ! 清理旧 Release #${item.id} 失败：${err.message}`));
    }
  }
}

main().catch((error) => {
  console.error(`Gitee 发布失败：${error.message}`);
  process.exit(1);
});
