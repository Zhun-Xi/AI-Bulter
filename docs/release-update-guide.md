# 软件更新与 Release 发布操作手册

本文档说明 AI-Bulter 应用内更新模块的实现结构，以及把仓库公开、配置 GitHub / Gitee Release 与 CI 密钥的完整步骤。

## 一、客户端实现概览

- **支持平台**：Windows（NSIS `setup.exe`）与 Android（arm64 / x86_64 APK），iOS 不在范围内。
- **数据源**：GitHub 与 Gitee 的 **Release 正式附件**，绝不下载仓库源码 zip / tar.gz。
  - GitHub：`GET /repos/{owner}/{repo}/releases/latest`，取 `assets` 中匹配的安装包与同名 `.sig`。
  - Gitee：`GET /repos/{owner}/{repo}/releases?direction=desc&per_page=20` 过滤 `!prerelease && !draft` 并挑最高 SemVer；优先读 `attach_files`（纯上传附件），缺失时兜底从 `assets` 剔除源码归档包。
- **安装包命名（两端必须一致）**：
  - `AI-Bulter_<version>_x64-setup.exe` + `AI-Bulter_<version>_x64-setup.exe.sig`
  - `AI-Bulter_<version>_arm64.apk` + `AI-Bulter_<version>_arm64.apk.sig`（可选 `_x86_64.apk`）
  - 辅助文件：`latest.json`（静态兼容）、`SHA256SUMS.txt`
  - **禁止上传** 56MB 的未压缩 `AI-Bulter_0.1.0_x64.exe` 或 debug APK、278MB 的 `models.zip`。
- **自动择优算法**：
  - 并发查询 GitHub 与 Gitee（各自超时 20 秒），统计每个源完整元数据查询耗时 `latencyMs`。
  - 在「包含当前平台安装包 + `.sig`」的候选中取最高 SemVer 版本作为目标版本。
  - 同一版本按 `latencyMs` 从低到高排序，选最低延迟源优先下载；开启「失败自动回退」时，若首选源失败会自动切换到同版本的其它镜像（进度事件会通知前端）。
  - 固定渠道模式下只查询所选渠道。
- **验签与防降级**（双端强制）：
  - 下载用 `.part` 临时文件流式写入（30 秒无数据超时、可取消），完成后先验签再改名。
  - 使用内置 Minisign 公钥验签，同时校验 `trusted comment` 里的 `version:<x.y.z>` 与目标版本一致（`tauri signer sign --app-version` 自动写入）。
  - `.sig` 文件兼容 Tauri CLI 默认的「整段 minisign 文本再做 base64」格式以及裸 minisign 文本。
- **安装方式**：
  - Windows：本地文件再次验签后构造标准 manifest 调 `tauri-plugin-updater` 的 `Updater::restore_update` → `Update::install(bytes)`，由官方 NSIS passive 安装流程完成覆盖安装、退出与重启（数据目录 `app_data_dir` 不受影响）。
  - Android：后端验签通过并返回受控目录内 APK 路径，前端调用 `window.aiBulterAppInstaller.install(path)`。原生桥校验路径必须位于应用私有目录（`filesDir`/`cacheDir`）内，检查「安装未知来源应用」权限（未授权则自动跳系统设置页），再用 `FileProvider` 拉起系统安装器。旧版无安装桥的 APK 会回退浏览器打开 Release 页。
- **隐私**：「启动时自动检查更新」默认 **关闭**（本地优先承诺），用户开启后才在启动 8 秒后检查，且 6 小时内命中缓存不重复请求 API。设置和缓存存在 `app_settings` KV 表（`update.settings` / `update.cache`），无数据库迁移。

## 二、密钥说明（务必保管好私钥）

本次已生成专用的 Tauri 更新签名密钥对（无密码）：

- **私钥**：`C:\Users\JunXi\.tauri\ai-bulter-updater.key`
- **公钥**：`C:\Users\JunXi\.tauri\ai-bulter-updater.key.pub`
- 公钥 base64 已写入 `app/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，以及 `src/update/mod.rs` 的 `UPDATER_PUBKEY_B64`（两者必须一致）。

> **重要**：
> 1. 私钥不在仓库里，也绝不能提交到 git。请立即复制一份到离线安全位置（如密码管理器或离线 U 盘）。**私钥丢失后将永远无法给老用户推送可验证通过的更新。**
> 2. Android 系统安装器升级要求 APK 使用同一个 Android keystore 签名：即现有的 `app/src-tauri/gen/android/aibulter-release.jks`（该文件与 `keystore.properties` 均被 gitignore）。请备份好 JKS 与口令。

## 三、GitHub 与 Gitee 仓库准备

### 1. GitHub
1. 将 `Zhun-Xi/AI-Bulter` 在 GitHub Settings → Danger Zone 中改为 **Public**。
2. 保持现有仓库作为代码与 Release 共用仓库即可（客户端只读 `/releases` API 和 Release 附件，不读源码归档）。
3. 在仓库 **Settings → Secrets and variables → Actions → Secrets** 添加：

| Secret 名 | 值 |
|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | `C:\Users\JunXi\.tauri\ai-bulter-updater.key` 文件的完整文本内容（可用 `Get-Content ... -Raw` 复制） |
| `ANDROID_KEYSTORE_BASE64` | `aibulter-release.jks` 的 base64（PowerShell：`[Convert]::ToBase64String([IO.File]::ReadAllBytes("app/src-tauri/gen/android/aibulter-release.jks"))`） |
| `ANDROID_KEYSTORE_PASSWORD` | `app/src-tauri/gen/android/keystore.properties` 中的 `storePassword` |
| `ANDROID_KEY_ALIAS` | `keystore.properties` 中的 `keyAlias` |
| `ANDROID_KEY_PASSWORD` | `keystore.properties` 中的 `keyPassword` |
| `GITEE_TOKEN`（可选） | Gitee 私人令牌（勾选 `projects` 权限），不配则自动跳过 Gitee 发布 |

`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 可不配置（本次生成的私钥无密码；若日后换成有密码的私钥再添加）。

### 2. Gitee
1. 在 Gitee 创建公开仓库，默认名建议为 `zhun-xi/ai-bulter`（与客户端默认一致）。
   - 如果实际 owner 或仓库名不同，可直接在应用内「设置 → 软件更新 → 仓库配置」里修改（或设 GitHub 仓库 Variables 里的 `GITEE_REPO=owner/repo`）。
2. 仓库附件注意点：
   - Gitee 单附件上限通常 100MB（GVP 200MB），当前 NSIS 约 16–25MB、APK 约 50MB 都远低于上限。
   - 仓库附件总量配额常见为 1GB，因此 CI 每次发布后会自动清理更早的历史 Release（默认保留最近 5 个，可通过 `GITEE_KEEP_RELEASES` 环境变量调整）。
   - Gitee 国内匿名 API 有约 60 次/小时/IP 限流，因此客户端默认不开启自动检查，且缓存 6 小时。
3. Gitee 私有令牌获取：Gitee 头像 → 设置 → 私人令牌 → 生成新令牌（至少勾选 `projects`），填到 GitHub Secret `GITEE_TOKEN`。

## 四、发版步骤

### 方式 A：GitHub Actions 自动发版（推荐）
1. 同步修改以下三处版本号（保持完全一致）：
   - `app/src-tauri/tauri.conf.json` 的 `"version"`
   - `app/src-tauri/Cargo.toml` 的 `package.version`
   - `app/package.json` 的 `"version"`
   （Android `versionCode` 由 Tauri 根据版本号自动递增计算，例如 `0.1.0 → 1000`，`0.2.0 → 2000`，无需手动改。）
2. 提交并推送 tag：
   ```powershell
   git add app/src-tauri/tauri.conf.json app/src-tauri/Cargo.toml app/package.json
   git commit -m "chore(release): v0.2.0"
   git tag v0.2.0
   git push origin Alpha v0.2.0
   ```
3. Actions 工作流 `.github/workflows/release.yml` 会自动：
   - `windows-latest` 构建 NSIS，用私钥签名 `.exe.sig`。
   - `ubuntu-latest` 构建 arm64 APK，用 JKS `apksigner` 签名，再用同一把更新私钥生成 `.apk.sig`。
   - 生成 `latest.json` 和 `SHA256SUMS.txt`。
   - GitHub：先创建 **Draft Release**，传完所有附件后再改为正式版。
   - Gitee（配置了 `GITEE_TOKEN` 时）：先把 tag 推到 Gitee，创建 `prerelease=true` 草稿，上传附件并核对大小，再 PATCH 为 `prerelease=false` 转正，最后清理超限的旧 Release。

> 也可以在 GitHub Actions 页面手动触发 `Release` 工作流（`workflow_dispatch`），传入已有的 tag 重跑发布。

### 方式 B：本地手动构建与发布
```powershell
# 1. 构建并签名 Windows NSIS
cd app
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content C:\Users\JunXi\.tauri\ai-bulter-updater.key -Raw)
pnpm tauri build --bundles nsis
cd ..
node scripts/prepare_release_assets.mjs --platform windows

# 2. 构建并签名 Android APK（Git Bash 下跑现有脚本，会自动从 tauri.conf.json 读版本号并生成 .apk.sig）
# 在 Git Bash 中先 export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/ai-bulter-updater.key)"
./scripts/build_android_release.sh aarch64
# 将脚本产出的 APK 复制整理并生成更新签名：
# node scripts/prepare_release_assets.mjs --platform android --arch arm64 --apk dist_build/AI-Bulter_<版本>_arm64.apk

# 3. 生成 latest.json / SHA256SUMS.txt
node scripts/prepare_release_assets.mjs --platform manifest
# 产物全部在 dist_release/ 下，手动上传到 GitHub / Gitee Release 即可。
```

## 五、端到端验收清单（仓库公开后做一次）
1. 在 GitHub/Gitee 发一个测试正式版（例如 `v0.1.1`），确认 Release 附件里有 `.exe`、`.exe.sig`、`.apk`、`.apk.sig`。
2. 用旧版本（`0.1.0`）Windows 客户端打开「设置 → 软件更新」：
   - 点「检查更新」→ 能看到新版本，首选源为延迟更低的镜像。
   - 点「下载更新」→ 进度条更新，中途可「取消下载」；断掉首选源可看到自动切换镜像提示。
   - 下载完成点「安装并重启」→ NSIS passive 覆盖安装并重启，版本号变为新版本，聊天记录保留。
3. 用旧版 Android APK 验证：若旧版还没有安装桥，会自动打开浏览器 Release 页兜底；装一次带安装桥的新版后，后续版本即可在应用内验签并直接拉起系统安装器（首次按提示允许安装未知来源应用）。
