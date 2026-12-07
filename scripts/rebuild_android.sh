#!/usr/bin/env bash
# Android debug APK 构建脚本（本机口径，路径见 CLAUDE 记忆 android-emulator-verification）。
#
# 为什么要 cargo clean：Tauri 通过 tauri::generate_context! 把 dist/ 嵌进 Rust 库，
# 只跑 pnpm build 不改变 Rust 输入指纹时，cargo 会复用旧 .so —— APK 里还是上一版前端。
# 所以默认先 clean，保证前端改动一定进包；纯 Rust 改动可用 --fast 跳过。
#
# 用法：
#   ./rebuild_android.sh          # 全量（前端 + Rust）
#   ./rebuild_android.sh --fast   # 只重编 Rust（前端没动时）
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$REPO_ROOT/app"
APK_PATH="$APP_DIR/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk"

export JAVA_HOME="${JAVA_HOME:-D:/Compiler/Java/26.0.2}"
export ANDROID_HOME="${ANDROID_HOME:-C:/Users/JunXi/AppData/Local/Android/Sdk}"
export NDK_HOME="${NDK_HOME:-$ANDROID_HOME/ndk/26.1.10909125}"

FAST=false
[[ "${1:-}" == "--fast" ]] && FAST=true

# 1. 前端产物（tsc 类型检查 + vite 打包）。
echo "==> 构建前端"
(cd "$APP_DIR" && pnpm build)

if [[ "$FAST" == false ]]; then
  # 2. 清掉 Rust 库，强制重新嵌入刚生成的 dist。
  echo "==> 清理 Rust 产物（确保 dist 被重新嵌入）"
  (cd "$APP_DIR/src-tauri" && cargo clean -p app)
fi

# 3. 打包。
echo "==> 打包 Android APK"
(cd "$REPO_ROOT" && pnpm --dir app tauri android build --debug --target x86_64)

if [[ ! -f "$APK_PATH" ]]; then
  echo "构建声称成功但找不到 APK：$APK_PATH" >&2
  exit 1
fi

echo
echo "==> 完成"
ls -l --time-style=+"%Y-%m-%d %H:%M" "$APK_PATH"
echo
echo "安装："
echo "  \"$ANDROID_HOME/platform-tools/adb.exe\" -e install -r -d \"$APK_PATH\""
