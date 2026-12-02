"use strict";

// Firefox と Chrome の差を吸収する。どちらも Manifest V3 で、API は Promise を返す。
// ブラウザ名では分けず、使える機能を見て分ける（同じコードで両方に入れるため）
const api = globalThis.browser || globalThis.chrome;

// 見ていないタブを、前面に出さずに撮れるか（Firefox の tabs.captureTab）
const CAN_CAPTURE_BACKGROUND = typeof api.tabs.captureTab === "function";

// ブラウザが保存している favicon を通信なしで読めるか（Chrome の "favicon" 権限。_favicon/ で読む）
const HAS_FAVICON_API = (api.runtime.getManifest().permissions || []).includes("favicon");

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

function isCapturableUrl(url) {
  return /^(https?|file):/.test(url || "");
}

async function hasAllUrls() {
  try {
    return await api.permissions.contains({ origins: ["<all_urls>"] });
  } catch (e) {
    return false;
  }
}
