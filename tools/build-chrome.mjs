// Chrome 用のフォルダ dist/chrome/ を作る。コードは Firefox と共通で、manifest だけ書き換える。
// Firefox はリポジトリ直下の manifest.json をそのまま読み込む（ビルド不要）。
// 使い方: node tools/build-chrome.mjs → chrome://extensions で「パッケージ化されていない拡張機能を読み込む」→ dist/chrome
import fs from "node:fs";
import path from "node:path";
import { root, SHARED_FILES } from "./lib.mjs";

const out = path.join(root, "dist", "chrome");
const m = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));

// 1. Firefox 専用の設定を外す
delete m.browser_specific_settings;
// 2. 背景処理は service worker。共通部分は background.js の先頭で importScripts する
m.background = { service_worker: "background.js" };
// 3. 全サイトへのアクセスは任意の権限にする（一覧のボタンから利用者が許可したときだけ付く）
m.optional_host_permissions = m.host_permissions;
delete m.host_permissions;
// 4. favicon をブラウザの保存分から読む（_favicon/。通信なし）。
//    scripting は Firefox の favicon 読み出し（icon-reader.js の注入）にだけ使うので外す
m.permissions = [...new Set([...m.permissions.filter((p) => p !== "scripting"), "favicon"])];

fs.rmSync(out, { recursive: true, force: true });
for (const f of SHARED_FILES) {
  const dest = path.join(out, f);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, f), dest);
}
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
console.log(`built ${path.relative(root, out)} (${SHARED_FILES.length + 1} files)`);
