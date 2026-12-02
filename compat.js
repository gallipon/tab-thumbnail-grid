"use strict";

// Firefox と Chrome の差を吸収する。どちらも Manifest V3 で、API は Promise を返す。
//
// ブラウザ名では分けず、使える機能を見て分ける（同じコードで両方に入れるため）。
// 機能の差を足すときは、ここにフラグを1つ足し、呼び出し側はそのフラグだけを見る。
//
//   CAN_CAPTURE_BACKGROUND  見ていないタブを前面に出さずに撮れる（Firefox の tabs.captureTab）
//   HAS_FAVICON_API         ブラウザが保存している favicon を通信なしで読める（Chrome の "favicon" 権限）
const api = globalThis.browser || globalThis.chrome;

const CAN_CAPTURE_BACKGROUND = typeof api.tabs.captureTab === "function";
const HAS_FAVICON_API = (api.runtime.getManifest().permissions || []).includes("favicon");

// 拡張の中でやり取りするメッセージの種類。
// 注: icon-reader.js（ページに注入する別の実行環境）は、このファイルを読まないので同じ文字列を直接書いている
const MSG = Object.freeze({
  THUMB_UPDATED: "thumb-updated", // 保存した → 一覧へ。{ key, incognito }
  ICON_UPDATED: "icon-updated", // 保存した → 一覧へ。{ keys, incognito }
  CAPTURE_MISSING: "capture-missing", // 一覧 → 背景処理。{ tabIds }
  CACHE_ICONS: "cache-icons", // 一覧 → 背景処理。{ tabIds }
  READ_ICON: "tabgrid-read-icon", // 背景処理 → icon-reader.js。{ url }
});

function faviconApiUrl(pageUrl, size = 32) {
  return `${api.runtime.getURL("/_favicon/")}?pageUrl=${encodeURIComponent(pageUrl)}&size=${size}`;
}

// tabs.onUpdated の絞り込み（第2引数）は Firefox だけ。Chrome は引数が合わないと例外になる
function onTabUpdated(listener, properties) {
  try {
    api.tabs.onUpdated.addListener(listener, { properties });
  } catch (e) {
    api.tabs.onUpdated.addListener(listener);
  }
}

// 返事の要らない通知。受け手がいないと Chrome は reject するので握りつぶす
function notify(msg) {
  try {
    const p = api.runtime.sendMessage(msg);
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    // 受け手なし
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 撮影できる URL か。about: / chrome: / view-source: / 他の拡張のページなどは API 側が拒否する
function isCapturableUrl(url) {
  return /^(https?|file):/.test(url || "");
}

// ======== 言語（_locales/<言語>/messages.json。ブラウザの表示言語に従う。無い言語は英語） ========

// 訳した文言。subs は $1, $2 … に入る
function t(key, ...subs) {
  return api.i18n.getMessage(key, subs.map(String)) || key;
}

// 画面の固定の文言を訳す。data-i18n は中身、data-i18n-title などは属性
function applyI18n(root) {
  for (const e of root.querySelectorAll("[data-i18n]")) e.textContent = t(e.dataset.i18n);
  for (const attr of ["title", "placeholder", "aria-label"]) {
    for (const e of root.querySelectorAll(`[data-i18n-${attr}]`)) {
      e.setAttribute(attr, t(e.getAttribute(`data-i18n-${attr}`)));
    }
  }
}

// ======== 撮影の結果 ========
// code は言語に依らない記号で、処理の判定に使う（"ok" で始まれば撮れた）。表示するときは resultText で訳す。
//   ok / ok-partial（読み込み完了前に撮った） / closed / bad-url / not-loaded / switched / switched-before /
//   navigated / no-permission / not-visible / unchanged / discarded / loading / error（detail に内容）
const makeResult = (code, detail) => (detail != null ? { code, detail: String(detail) } : { code });
const isOk = (r) => !!r && r.code.startsWith("ok");
const resultText = (r) => t(`result_${r.code.replace(/-/g, "_")}`, ...(r.detail != null ? [r.detail] : []));

async function hasAllUrls() {
  try {
    return await api.permissions.contains({ origins: ["<all_urls>"] });
  } catch (e) {
    return false;
  }
}
