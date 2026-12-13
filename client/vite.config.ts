import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { readFileSync, readdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { Plugin } from "vite";
import { devProjectFiles } from "./devProjectFiles";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

/**
 * 从 mxu 配置文件读取 allowLanAccess 设置，与 Rust 后端保持一致。
 * 读取失败时静默返回 false（不影响启动）。
 */
function readAllowLanAccess(): boolean {
  try {
    const configDir = path.resolve(__dirname, "src-tauri/target/debug/config");
    const files = readdirSync(configDir).filter(
      (f) => f.startsWith("mxu-") && f.endsWith(".json")
    );
    if (files.length === 0) return false;
    const content = readFileSync(path.join(configDir, files[0]), "utf-8");
    const config = JSON.parse(content);
    return config?.settings?.allowLanAccess === true;
  } catch {
    return false;
  }
}

const allowLanAccess = readAllowLanAccess();

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf-8")
) as { version?: string };
const mxuVersion = pkg.version ?? "0.0.0";

function aggregatorLocalIcons(): Plugin {
  const paths = JSON.parse(readFileSync(path.resolve(__dirname, 'src/data/aggregatorWikiIcons.json'), 'utf8')) as Record<string, string>;
  const directory = path.resolve(__dirname, '../cache/aggregator/icons');
  return { name: 'aggregator-local-icons', apply: 'serve', configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/api/aggregator/icon') return next();
      const name = url.searchParams.get('name') ?? '', rel = Object.prototype.hasOwnProperty.call(paths, name) ? paths[name] : '';
      if (!name || /[\x00-\x1f\x7f/\\<>:"|?*]/.test(name) || name.includes('..') || /[. ]$/.test(name) || !/^[0-9a-f]\/[0-9a-f]{2}\/[A-Za-z0-9_-]+\.(?:png|webp|jpe?g)$/.test(rel)) {
        response.statusCode = 400; response.end('Invalid icon name'); return;
      }
      try {
        const extension = rel.split('.').pop()!, file = path.join(directory, `${name}.${extension}`);
        if ((await stat(file)).size > 2 * 1024 * 1024) return next();
        const bytes = await readFile(file);
        const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
            : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : '';
        if (!mime) return next();
        response.setHeader('Content-Type', mime); response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        response.setHeader('X-Content-Type-Options', 'nosniff'); response.end(bytes);
      } catch { next(); } // Missing files continue to the existing Rust /api proxy.
    });
  } };
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [devProjectFiles(path.resolve(__dirname, "..")), aggregatorLocalIcons(), react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@resource-data": path.resolve(__dirname, "../resource/data"),
    },
  },
  define: {
    __MXU_VERSION__: JSON.stringify(mxuVersion),
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");
          if (normalizedId.includes("node_modules")) {
            // React 核心 - 必须精确匹配 react-dom
            if (normalizedId.includes("/react-dom/")) {
              return "vendor-react-dom";
            }
            if (normalizedId.includes("/react/")) {
              return "vendor-react";
            }
            // Markdown 渲染
            if (normalizedId.includes("/marked/") || normalizedId.includes("/dompurify/")) {
              return "vendor-markdown";
            }
            // 拼音索引与速查
            if (normalizedId.includes("/pinyin-pro/")) {
              return "vendor-pinyin";
            }
            // 工具库
            if (
              normalizedId.includes("/semver/") ||
              normalizedId.includes("/jsonc-parser/") ||
              normalizedId.includes("/clsx/") ||
              normalizedId.includes("/loglevel/")
            ) {
              return "vendor-utils";
            }
            // 国际化（并入 React vendor，避免 chunk 环依赖）
            if (normalizedId.includes("/i18next/") || normalizedId.includes("/react-i18next/")) {
              return "vendor-react";
            }
            // UI 组件
            if (
              normalizedId.includes("/lucide-react/") ||
              normalizedId.includes("/react-colorful/") ||
              normalizedId.includes("/@radix-ui/")
            ) {
              return "vendor-ui";
            }
            // 拖拽
            if (normalizedId.includes("/@dnd-kit/")) {
              return "vendor-dnd";
            }
            // Tauri 相关
            if (normalizedId.includes("/@tauri-apps/")) {
              return "vendor-tauri";
            }
          }
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // Static build previews must not inherit the development backend proxies.
  preview: {
    proxy: {},
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || (allowLanAccess ? "0.0.0.0" : false),
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
    fs: {
      allow: [path.resolve(__dirname), path.resolve(__dirname, "../resource/data")],
    },
    // 开发时将 /api 代理到 axum 后端（port 12701）
    // 用于浏览器直接打开 localhost:1420 时访问后端 API
    proxy: {
      "/xbgd-dev-api": {
        target: "https://xbgd.sanha2333.cn",
        changeOrigin: true,
        followRedirects: false,
        rewrite: (requestPath) => requestPath.replace(/^\/xbgd-dev-api/, "/api"),
      },
      "/api/ws": {
        target: "ws://localhost:12701",
        ws: true,
        changeOrigin: true,
      },
      "/api": {
        target: "http://localhost:12701",
        changeOrigin: true,
      },
    },
  },
}));
