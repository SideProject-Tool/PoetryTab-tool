#!/bin/bash
# 网页版构建 + 部署到 Cloudflare Worker（sync.pathmemos.com）
# 直接在当前控制机执行，不依赖任何远程构建机 / ECS
set -e
cd "$(dirname "$0")"

# 1) 构建共享 React 应用（网页目标）
pnpm exec vite build --config vite.web.config.mjs

# 2) 入口 HTML 归位到产物根目录；补齐图标资源（与扩展共用 public/icon，不依赖扩展构建产物）
if [ -f dist-web/web/index.html ]; then
  mv dist-web/web/index.html dist-web/index.html
  rm -rf dist-web/web
fi
rm -rf dist-web/icon
cp -r public/icon dist-web/icon

# 3) 本机直接部署（凭据从控制机 /root/.secrets.env 读取，不输出密钥）
if [ -f /root/.secrets.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /root/.secrets.env
  set +a
fi
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "✗ 缺少 CLOUDFLARE_API_TOKEN（应位于 /root/.secrets.env）" >&2
  exit 1
fi
if ! command -v wrangler >/dev/null 2>&1; then
  echo "✗ 未找到 wrangler（控制机需先安装 Wrangler CLI）" >&2
  exit 1
fi

wrangler deploy --config worker/wrangler.toml

echo "网页版部署完成：https://sync.pathmemos.com"
