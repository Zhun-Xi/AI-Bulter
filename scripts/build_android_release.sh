#!/usr/bin/env bash
# Android release APK：构建 → 签名 → 归档到 dist_build/
#
# 三条容易踩的坑，脚本都替你处理了：
# 1. Tauri 用 tauri::generate_context! 把 dist/ 嵌进 Rust 库；只跑 pnpm build
#    而 Rust 输入指纹没变时 cargo 会复用旧 .so，APK 里还是上一版前端。
#    → 默认先 cargo clean -p app。
# 2. gen/android/app/src/main/assets/ 是历史残留目录，会被整目录打进 APK，
#    导致包里同时存在多份 index-*.js 且 index.html 可能指向旧的那份。
#    → 构建前清空。
# 3. Tauri 产出的 release APK 是 unsigned（生成工程被 gitignore，签名块会丢）。
#    → 用 apksigner 按 keystore.properties 手动签名。
#
# 用法：
#   ./build_android_release.sh            # aarch64（真机默认）
#   ./build_android_release.sh x86_64     # 模拟器
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$REPO_ROOT/app"
GEN_ANDROID="$APP_DIR/src-tauri/gen/android"
TARGET="${1:-aarch64}"

export JAVA_HOME="${JAVA_HOME:-D:/Compiler/Java/26.0.2}"
export ANDROID_HOME="${ANDROID_HOME:-C:/Users/JunXi/AppData/Local/Android/Sdk}"
export NDK_HOME="${NDK_HOME:-$ANDROID_HOME/ndk/26.1.10909125}"
BUILD_TOOLS="${BUILD_TOOLS:-$ANDROID_HOME/build-tools/36.0.0}"

case "$TARGET" in
  aarch64) ARCH_SUFFIX="arm64" ;;
  x86_64) ARCH_SUFFIX="x86_64" ;;
  *) echo "不支持的 target：$TARGET（可用 aarch64 / x86_64）" >&2; exit 1 ;;
esac

VERSION="$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('$APP_DIR/src-tauri/tauri.conf.json','utf8')).version)")"
OUT_APK="$REPO_ROOT/dist_build/AI-Bulter_${VERSION}_${ARCH_SUFFIX}.apk"

echo "==> 构建前端"
(cd "$APP_DIR" && pnpm build)

echo "==> 清除历史残留 assets（否则 APK 里会塞多份旧 bundle）"
rm -rf "$GEN_ANDROID/app/src/main/assets"

echo "==> 清理 Rust 产物（确保 dist 被重新嵌入）"
(cd "$APP_DIR/src-tauri" && cargo clean -p app)

echo "==> 打包 release APK（$TARGET）"
(cd "$REPO_ROOT" && pnpm --dir app tauri android build --apk --target "$TARGET" --features android-build)

UNSIGNED="$GEN_ANDROID/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk"
if [[ ! -f "$UNSIGNED" ]]; then
  # 某些版本会直接产出已签名文件。
  SIGNED_INPLACE="$GEN_ANDROID/app/build/outputs/apk/universal/release/app-universal-release.apk"
  if [[ -f "$SIGNED_INPLACE" ]]; then
    UNSIGNED="$SIGNED_INPLACE"
  else
    echo "找不到 release APK" >&2
    exit 1
  fi
fi

echo "==> 签名"
mkdir -p "$REPO_ROOT/dist_build"
# 从 keystore.properties 读口令，避免把口令写进命令历史。
PROPS="$GEN_ANDROID/keystore.properties"
read_prop() { grep -E "^$1=" "$PROPS" | head -1 | cut -d= -f2-; }
STORE_PASS="$(read_prop storePassword)"
KEY_PASS="$(read_prop keyPassword)"
KEY_ALIAS="$(read_prop keyAlias)"

"$BUILD_TOOLS/apksigner.bat" sign \
  --ks "$GEN_ANDROID/aibulter-release.jks" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$STORE_PASS" \
  --key-pass "pass:$KEY_PASS" \
  --out "$OUT_APK" \
  "$UNSIGNED"

echo "==> 校验"
"$BUILD_TOOLS/apksigner.bat" verify "$OUT_APK" && echo "签名有效"
"$BUILD_TOOLS/aapt2.exe" dump badging "$OUT_APK" 2>/dev/null | grep -E "^package|targetSdkVersion" | head -2

echo
echo "==> 完成"
ls -l --time-style=+"%Y-%m-%d %H:%M" "$OUT_APK"

# 若提供了更新签名私钥（TAURI_SIGNING_PRIVATE_KEY 明文私钥内容），顺带生成应用内更新用的 .sig
if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "==> 生成更新验签签名（--app-version $VERSION）"
  (cd "$APP_DIR" && pnpm tauri signer sign --app-version "$VERSION" "$OUT_APK")
  ls -l --time-style=+"%Y-%m-%d %H:%M" "${OUT_APK}.sig"
fi
