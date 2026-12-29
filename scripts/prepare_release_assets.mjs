#!/usr/bin/env node
/**
 * 收集、签名并整理应用内更新用的 Release 产物（GitHub / Gitee 双端完全同名）。
 *
 * 命名约定（后端 `PackageSpec` 与 `tauri-plugin-updater` 都依赖这些名字）：
 * - Windows: `AI-Bulter_<version>_x64-setup.exe` + `.exe.sig`
 * - Android: `AI-Bulter_<version>_arm64.apk`（或 `x86_64`）+ `.apk.sig`
 * - `latest.json`、`SHA256SUMS.txt`（`--platform manifest` 汇总生成）
 *
 * 为什么不直接用 bundler 自动生成的更新包：
 * - Windows NSIS 安装包本身（约 15-25MB）就能被官方 updater 验签安装，无需再上传 `.nsis.zip`。
 * - `createUpdaterArtifacts: false` 保证本地没有私钥时也能正常打包；
 *   发布时由本脚本显式调用 `tauri signer sign --app-version` 生成带版本绑定的 `.sig`。
 *
 * 私钥环境变量：
 * - `TAURI_SIGNING_PRIVATE_KEY`：私钥文本内容（推荐，CI Secrets）或本机私钥文件路径。
 * - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：可选密码。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = path.join(ROOT, "app");

function arg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

function readVersion() {
  const configPath = path.join(APP_DIR, "src-tauri", "tauri.conf.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return { version: config.version, githubRepo: process.env.GITHUB_REPO || "Zhun-Xi/AI-Bulter" };
}

function resolvePrivateKey() {
  let rawInput = process.env.TAURI_SIGNING_PRIVATE_KEY || "";
  const fromFile = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || "";
  if (!rawInput && fromFile) rawInput = fromFile;
  if (rawInput && fs.existsSync(rawInput) && fs.statSync(rawInput).isFile()) {
    rawInput = fs.readFileSync(rawInput, "utf8");
  }
  const raw = rawInput.trim();
  if (!raw || raw.length < 80) {
    throw new Error(
      "缺少有效的 TAURI_SIGNING_PRIVATE_KEY（或 TAURI_SIGNING_PRIVATE_KEY_PATH）。拒绝产出未签名安装包。",
    );
  }
  return raw;
}

function signWithUpdaterKey(filePath, version, keyContent) {
  const env = { ...process.env, TAURI_SIGNING_PRIVATE_KEY: keyContent };
  delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
  const tauriJs = path.join(APP_DIR, "node_modules", "@tauri-apps", "cli", "tauri.js");
  const result = spawnSync(
    process.execPath,
    [tauriJs, "signer", "sign", "--app-version", version, filePath],
    {
      env,
      encoding: "utf8",
      cwd: APP_DIR,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tauri signer sign 失败（exit ${result.status}）：${result.stderr || result.stdout}`);
  }
  const sigPath = `${filePath}.sig`;
  if (!fs.existsSync(sigPath)) {
    throw new Error(`签名文件未生成：${sigPath}`);
  }
  return sigPath;
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function prepareWindows(version, outDir) {
  const nsisDir = path.resolve(arg("--nsis-dir", path.join(APP_DIR, "src-tauri", "target", "release", "bundle", "nsis")));
  const expected = `AI-Bulter_${version}_x64-setup.exe`;
  let source = path.join(nsisDir, expected);
  if (!fs.existsSync(source)) {
    const candidates = fs
      .readdirSync(nsisDir)
      .filter((name) => name.endsWith("_x64-setup.exe"))
      .map((name) => path.join(nsisDir, name));
    if (candidates.length === 0) {
      throw new Error(`在 ${nsisDir} 找不到 NSIS 安装包 ${expected}`);
    }
    source = candidates[0];
    console.warn(`提示：按精确名未找到 ${expected}，使用 ${path.basename(source)}`);
  }

  const dest = path.join(outDir, expected);
  fs.copyFileSync(source, dest);
  const key = resolvePrivateKey();
  const sigPath = signWithUpdaterKey(dest, version, key);
  console.log(`✔ Windows 安装包与签名已就绪：\n  ${dest}\n  ${sigPath}`);
  return dest;
}

function prepareAndroid(version, outDir) {
  const apk = arg("--apk", "");
  const arch = arg("--arch", "arm64");
  if (!arch || (arch !== "arm64" && arch !== "x86_64")) {
    throw new Error("--arch 只支持 arm64 或 x86_64");
  }
  if (!apk || !fs.existsSync(path.resolve(apk))) {
    throw new Error(`找不到已签名的 APK：${apk}（请先用 apksigner 完成 JKS 签名再传入 --apk）`);
  }
  const expected = `AI-Bulter_${version}_${arch}.apk`;
  const dest = path.join(outDir, expected);
  fs.copyFileSync(path.resolve(apk), dest);
  const key = resolvePrivateKey();
  const sigPath = signWithUpdaterKey(dest, version, key);
  console.log(`✔ Android APK 与更新签名已就绪：\n  ${dest}\n  ${sigPath}`);
  return dest;
}

function writeManifest(version, githubRepo, outDir) {
  const entries = fs
    .readdirSync(outDir)
    .filter((name) => /\.(exe|apk)$/.test(name))
    .sort();

  const windowsExe = entries.find((name) => name.endsWith("_x64-setup.exe"));
  const releaseBaseUrl = `https://github.com/${githubRepo}/releases/download/v${version}`;
  const manifest = {
    version,
    notes: "AI-Bulter 最新正式版本，详见 GitHub / Gitee Release 更新说明。",
    pub_date: new Date().toISOString(),
    platforms: {},
  };

  if (windowsExe) {
    const sigFile = `${windowsExe}.sig`;
    const sigPath = path.join(outDir, sigFile);
    if (!fs.existsSync(sigPath)) {
      throw new Error(`缺少 ${sigFile}，不能写入 latest.json`);
    }
    // Tauri CLI 写出的 .sig 内容本身就是 base64 后的 minisign 文本，正是 updater 期望的 signature 格式。
    const signature = fs.readFileSync(sigPath, "utf8").trim();
    const platformEntry = {
      signature,
      url: `${releaseBaseUrl}/${encodeURIComponent(windowsExe)}`,
    };
    manifest.platforms["windows-x86_64"] = platformEntry;
    manifest.platforms["windows-x86_64-nsis"] = platformEntry;
  }

  const latestPath = path.join(outDir, "latest.json");
  fs.writeFileSync(latestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const sumTargets = fs
    .readdirSync(outDir)
    .filter((name) => /\.(exe|exe\.sig|apk|apk\.sig)$/.test(name))
    .sort();
  const sums = sumTargets
    .map((name) => `${sha256(path.join(outDir, name))}  ${name}`)
    .join("\n");
  fs.writeFileSync(path.join(outDir, "SHA256SUMS.txt"), `${sums}\n`, "utf8");
  console.log(`✔ 已生成 latest.json 与 SHA256SUMS.txt（共 ${sumTargets.length} 个发布文件）`);
}

function main() {
  const platform = arg("--platform", "");
  const outDir = path.resolve(arg("--out", path.join(ROOT, "dist_release")));
  const { version, githubRepo } = readVersion();
  fs.mkdirSync(outDir, { recursive: true });

  switch (platform) {
    case "windows":
      prepareWindows(version, outDir);
      break;
    case "android":
      prepareAndroid(version, outDir);
      break;
    case "manifest":
      writeManifest(version, githubRepo, outDir);
      break;
    default:
      throw new Error(
        "用法：node scripts/prepare_release_assets.mjs --platform windows|android|manifest [--out dist_release] [--nsis-dir ...] [--apk ...] [--arch arm64]",
      );
  }
}

try {
  main();
} catch (error) {
  console.error(`发布产物准备失败：${error.message}`);
  process.exit(1);
}
