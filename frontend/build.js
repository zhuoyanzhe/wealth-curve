#!/usr/bin/env node
/**
 * 轻量构建脚本：把 src/ 里人类可读的源码，压缩 + 变量名混淆成 dist/ 里实际部署的文件。
 *
 * 用到的工具只有 terser（JS 压缩/混淆），不需要 webpack/vite 这类重的构建链。
 * 这不是强加密，浏览器端代码理论上总能被还原——它只是让代码不再是“格式化良好、
 * 变量名语义清晰”的样子，提高随手复制粘贴的门槛，仅此而已。
 *
 * 用法：
 *   cd frontend
 *   npm install        # 第一次需要安装 terser
 *   node build.js
 *
 * 产物会写到 frontend/dist/，Cloudflare Pages 部署时把 Build output directory
 * 设置成 "frontend/dist" 即可。
 */
const fs = require("fs");
const path = require("path");
const { minify } = require("terser");

const SRC = path.join(__dirname, "src");
const DIST = path.join(__dirname, "dist");

async function minifyJs(code) {
  const result = await minify(code, {
    compress: { passes: 2 },
    mangle: { toplevel: true },
    format: { comments: false },
  });
  if (result.error) throw result.error;
  return result.code;
}

function minifyCss(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")   // 去注释
    .replace(/\s+/g, " ")                // 折叠空白
    .replace(/\s*([{}:;,>])\s*/g, "$1")  // 去符号周围空白
    .replace(/;}/g, "}")
    .trim();
}

async function build() {
  fs.mkdirSync(DIST, { recursive: true });

  // JS：压缩 + 混淆变量名
  const appJs = fs.readFileSync(path.join(SRC, "app.js"), "utf8");
  const appMin = await minifyJs(appJs);
  fs.writeFileSync(path.join(DIST, "app.min.js"), appMin);

  // CSS：简单压缩（不混淆，类名要保持和 HTML 一致）
  const css = fs.readFileSync(path.join(SRC, "style.css"), "utf8");
  fs.writeFileSync(path.join(DIST, "style.css"), minifyCss(css));

  // HTML：原样拷贝，只把 <script src="app.js"> 换成 app.min.js
  ["index.html", "about.html"].forEach((name) => {
    let html = fs.readFileSync(path.join(SRC, name), "utf8");
    html = html.replace('src="app.js"', 'src="app.min.js"');
    fs.writeFileSync(path.join(DIST, name), html);
  });

  // 图标、SEO 相关文件等静态资源：原样拷贝，缺失不报错（方便以后增删文件）
  [
    "favicon.svg",
    "favicon.png",
    "apple-touch-icon.png",
    "og-image.png",
    "sitemap.xml",
    "robots.txt",
    "share-qr.png",
  ].forEach((name) => {
    const from = path.join(SRC, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(DIST, name));
  });

  console.log("构建完成 → frontend/dist/");
}

build().catch((err) => {
  console.error("构建失败：", err);
  process.exit(1);
});
