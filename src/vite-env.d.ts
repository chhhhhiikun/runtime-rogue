/// <reference types="vite/client" />

// vite.config.ts の define でビルド時に埋め込む（画面右下のビルド情報用）
declare const __APP_VERSION__: string;
declare const __GIT_BRANCH__: string;
declare const __GIT_COMMIT__: string;
