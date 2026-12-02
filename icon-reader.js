"use strict";

// favicon の読み出し役（コンテンツスクリプト）。
// 背景ページが tabs.executeScript({file}) で読み込まれたタブにだけ注入し、tabs.sendMessage で頼む。
// ページ自身として（content.fetch）HTTP キャッシュから読み、data: URL で返す。
// cache: "only-if-cached" なので、キャッシュに無ければ失敗するだけで通信は起きない。
// only-if-cached は mode: "same-origin" でしか使えないため、別オリジン（CDN 等）の favicon は取れない。
// 注: メッセージの種類 "tabgrid-read-icon" は compat.js の MSG.READ_ICON と同じ文字列
// （このファイルはページの中で動く別の実行環境なので、compat.js を読めない）
if (!window.__tabgridIconReader) {
  window.__tabgridIconReader = true; // 同じページへ2回注入されても listener を重ねない

  const MAX_ICON_BYTES = 100 * 1024;

  const readIcon = async (url) => {
    try {
      const res = await content.fetch(url, { cache: "only-if-cached", mode: "same-origin" });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.size === 0 || blob.size > MAX_ICON_BYTES) return null;
      if (/^(text|application\/(json|xml|xhtml))/.test(blob.type)) return null; // エラーページ等
      return await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => resolve(null);
        fr.readAsDataURL(blob);
      });
    } catch (e) {
      return null;
    }
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "tabgrid-read-icon" || typeof msg.url !== "string") return;
    return readIcon(msg.url);
  });
}
