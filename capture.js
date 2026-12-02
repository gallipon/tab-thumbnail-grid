"use strict";

// 撮影と保存。背景処理（background.js）と一覧ページ（overview-batch.js）の両方から使う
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
    const msg = { type: MSG.THUMB_UPDATED, key, incognito: !!tab.incognito };
    notify(msg);
    return msg;
  }

  // 撮って、撮影中に遷移・切り替えが無かったかを確かめてから保存する（別ページの画像を保存しないため）。
  // 背景処理の自動撮影・休止タブの読み込んで撮る・表示して撮影の3つが共通で使う。
  //   allowBackground  見ていないタブも撮る（Firefox のみ有効）
  //   requireActive    撮影の間ずっと表示中であること（前面に出して撮るとき）
  //   shouldSave       保存の直前に呼ぶ。false を返すと保存しない（変化の無い画像を書かないため）
  // 戻り値: { result, msg }。result は撮影の結果（compat.js の makeResult。isOk なら保存した）。
  // msg は保存したときの通知の内容
  async function captureAndSave(tab, { allowBackground = false, requireActive = false, shouldSave = null } = {}) {
    let dataUrl;
    try {
      dataUrl = await grab(tab, { allowBackground });
    } catch (e) {
      return { result: makeResult("error", e && e.message) };
    }
    if (!dataUrl) return { result: makeResult(tab.active ? "no-permission" : "not-visible") };

    const after = await api.tabs.get(tab.id).catch(() => null);
    if (!after) return { result: makeResult("closed") };
    if (after.url !== tab.url) return { result: makeResult("navigated") };
    if ((requireActive || tab.active) && !after.active) return { result: makeResult("switched") };
    if (shouldSave && !shouldSave(dataUrl)) return { result: makeResult("unchanged") };

    const msg = await save(tab, dataUrl);
    return { result: makeResult(tab.status === "complete" ? "ok" : "ok-partial"), msg };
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
        .sendMessage(tab.id, { type: MSG.READ_ICON, url: tab.favIconUrl })
        .catch(() => null);
      if (typeof res === "string" && res.startsWith("data:")) data = res;
    }
    if (!data) return null;

    const keys = TG_DB.iconKeys(tab.url, tab.favIconUrl);
    for (const key of keys) {
      if (tab.incognito) await TG_PRIV.setIcon(key, data);
      else await TG_DB.put("icons", { key, data, ts: Date.now() });
    }
    const msg = { type: MSG.ICON_UPDATED, keys, incognito: !!tab.incognito };
    notify(msg);
    return msg;
  }

  // ---- タブの状態を待つ ----

  // 条件を満たすまで待つ。時間切れでも最後に見たタブを返す（閉じられたら null）
  async function waitTab(tabId, timeout, cond) {
    const end = Date.now() + timeout;
    let t = null;
    do {
      t = await api.tabs.get(tabId).catch(() => null);
      if (!t || cond(t)) return t;
      await sleep(300);
    } while (Date.now() < end);
    return t;
  }

  // 休止しておらず、status が complete のまま stableMs 続くまで待つ。時間切れでも最後に見たタブを返す。
  // 完了の直後にリダイレクトやスクリプトでまた読み込み中に戻るページがあるため、一度 complete を見ただけでは返さない
  async function waitStable(tabId, timeout, stableMs) {
    const end = Date.now() + timeout;
    let since = null;
    let t = null;
    do {
      t = await api.tabs.get(tabId).catch(() => null);
      if (!t) return null;
      if (!t.discarded && t.status === "complete") {
        if (since === null) since = Date.now();
        if (Date.now() - since >= stableMs) return t;
      } else {
        since = null;
      }
      await sleep(250);
    } while (Date.now() < end);
    return t;
  }

  return { THUMB_WIDTH, grab, save, captureAndSave, cacheIcon, waitTab, waitStable };
})();
