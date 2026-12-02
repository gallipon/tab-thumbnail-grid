"use strict";

// 撮影と保存。背景処理と一覧ページ（休止タブの一括撮影）の両方から使う
const TG_CAP = (() => {
  const THUMB_WIDTH = 480; // 保存する画像の幅（px）

  // タブの画像を data: URL で返す。撮れない状態なら null
  //   Firefox: 表示中は captureVisibleTab、見ていないタブは captureTab（allowBackground のとき）。縮小は scale で指定
  //   Chrome:  表示中のタブだけ。撮った後に自前で縮小する（captureVisibleTab に縮小の指定が無い）
  async function grab(tab, { allowBackground }) {
    if (CAN_CAPTURE_BACKGROUND) {
      const opts = { format: "jpeg", quality: 70, scale: Math.min(1, THUMB_WIDTH / (tab.width || 1280)) };
      if (tab.active) return api.tabs.captureVisibleTab(tab.windowId, opts);
      if (allowBackground) return api.tabs.captureTab(tab.id, opts);
      return null;
    }
    if (!tab.active) return null;
    const raw = await api.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 85 });
    return shrink(raw, THUMB_WIDTH);
  }

  async function shrink(dataUrl, width) {
    const blob = await (await fetch(dataUrl)).blob(); // data: URL のデコードのみ。通信は発生しない
    const bmp = await createImageBitmap(blob);
    if (bmp.width <= width) {
      bmp.close();
      return dataUrl;
    }
    const height = Math.round((bmp.height * width) / bmp.width);
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").drawImage(bmp, 0, 0, width, height);
    bmp.close();
    return blobToDataUrl(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 }));
  }

  // FileReader が無い service worker でも動く形で data: URL にする
  async function blobToDataUrl(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return `data:${blob.type || "image/jpeg"};base64,${btoa(bin)}`;
  }

  // 保存して、一覧ページへ知らせる。知らせた内容を返す（送り手の一覧は自分の通知を受け取らないため）
  async function save(tab, dataUrl) {
    const key = TG_DB.keyFor(tab.url);
    if (tab.incognito) {
      await TG_PRIV.setThumb(key, dataUrl);
    } else {
      const blob = await (await fetch(dataUrl)).blob();
      await TG_DB.put("thumbs", { key, blob, ts: Date.now() });
    }
    const msg = { type: "thumb-updated", key, incognito: !!tab.incognito };
    notify(msg);
    return msg;
  }

  // favicon を保存する（Firefox 用）。Chrome は _favicon/ で直接読めるので何もしない。
  // 読み込み済みのタブに icon-reader.js を注入し、ページ自身の HTTP キャッシュから読ませる。
  // キャッシュに無ければ失敗するだけで、通信は起きない（詳細は icon-reader.js）
  async function cacheIcon(tab) {
    if (HAS_FAVICON_API) return null;
    if (!tab || tab.discarded || !tab.favIconUrl || !/^https?:/.test(tab.url || "")) return null;

    let data = null;
    if (tab.favIconUrl.startsWith("data:")) {
      data = tab.favIconUrl; // そのまま保存（再起動後にオリジンで引けるように）
    } else if (/^https?:/.test(tab.favIconUrl) && (await hasAllUrls())) {
      await api.scripting
        .executeScript({ target: { tabId: tab.id }, files: ["icon-reader.js"] })
        .catch(() => null);
      const res = await api.tabs
        .sendMessage(tab.id, { type: "tabgrid-read-icon", url: tab.favIconUrl })
        .catch(() => null);
      if (typeof res === "string" && res.startsWith("data:")) data = res;
    }
    if (!data) return null;

    const keys = TG_DB.iconKeys(tab.url, tab.favIconUrl);
    for (const key of keys) {
      if (tab.incognito) await TG_PRIV.setIcon(key, data);
      else await TG_DB.put("icons", { key, data, ts: Date.now() });
    }
    const msg = { type: "icon-updated", keys, incognito: !!tab.incognito };
    notify(msg);
    return msg;
  }

  return { THUMB_WIDTH, grab, save, cacheIcon };
})();
