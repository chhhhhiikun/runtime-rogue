import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

// 画面に表示するビルド情報（バージョン・ブランチ・コミットID）をビルド時に埋め込む。
// Gitが使えない環境（アーカイブで受け取った場合など）でもビルドが失敗しないよう、取得できなければ "unknown"。
function git(command: string): string {
  try {
    return execSync(`git ${command}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}

const appVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8")).version as string;
// GitHub Actionsではブランチ名のないチェックアウトになるため、環境変数を優先して使う
const gitBranch = process.env.GITHUB_REF_NAME || git("branch --show-current") || "unknown";
const gitCommit = process.env.GITHUB_SHA?.slice(0, 7) || git("rev-parse --short HEAD") || "unknown";

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __GIT_BRANCH__: JSON.stringify(gitBranch),
    __GIT_COMMIT__: JSON.stringify(gitCommit),
  },
  // 絶対パス（/assets/...）だとElectronのfile://読み込みで壊れるため相対パスにする。
  // 通常の静的ホスティング（.bat経由のローカルサーバー等）にも影響しない
  base: "./",
  // worker は ES module 形式で出力（import を使えるように）
  worker: {
    format: "es",
  },
  plugins: [
    VitePWA({
      registerType: "autoUpdate",
      // Monaco Editorの言語ワーカー（ts.worker等）が数MB単位あるため、
      // デフォルトの2MB上限だとservice workerのプリキャッシュから漏れてしまう
      workbox: {
        maximumFileSizeToCacheInBytes: 10 * 1024 * 1024,
      },
      // モバイル向けチューニングはまだしていないので、まずはデスクトップでの
      // 「インストールして専用ウィンドウで起動できる」体験のみを目的にする
      manifest: {
        name: "RuntimeRogue",
        short_name: "RuntimeRogue",
        description: "JavaScriptを書いて敵を倒すデッキ構築ローグライク",
        lang: "ja",
        start_url: ".",
        display: "standalone",
        background_color: "#0e1118",
        theme_color: "#0e1118",
        icons: [
          { src: "icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
        ],
      },
    }),
  ],
});
