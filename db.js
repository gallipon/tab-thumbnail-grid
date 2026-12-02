"use strict";

// ローカルキャッシュ（IndexedDB）。背景ページと一覧ページは同じ拡張のオリジンなので、同じ DB を直接読める。
//
// thumbs: サムネイル。キーは「# 以下を除いた URL」。タブ ID は再起動で変わるため使わない。
//         こうしておくと休止中（discarded）で復元されたタブにも前回の画像を出せる
// icons:  favicon（data: URL）。キーは "u:<favicon の URL>" と "o:<ページのオリジン>" の2通りで入れる。
//         再起動後に favIconUrl が取れない／変わったときはオリジンで引く
const TG_DB = (() => {
  const NAME = "tabgrid";
  const VERSION = 2;
  let dbPromise = null;

  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(NAME, VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const name of ["thumbs", "icons"]) {
            if (!db.objectStoreNames.contains(name)) {
              db.createObjectStore(name, { keyPath: "key" }).createIndex("ts", "ts");
            }
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error);
        };
      });
    }
    return dbPromise;
  }

  function done(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function keyFor(url) {
    try {
      const u = new URL(url);
      u.hash = "";
      return u.href;
    } catch (e) {
      return url;
    }
  }

  // favicon を引くキー。強い順（favicon の URL → ページのオリジン）
  function iconKeys(pageUrl, favIconUrl) {
    const keys = [];
    if (favIconUrl && !favIconUrl.startsWith("data:")) keys.push(`u:${favIconUrl}`);
    try {
      const origin = new URL(pageUrl).origin;
      if (origin && origin !== "null") keys.push(`o:${origin}`);
    } catch (e) {
      // 解釈できない URL はオリジンのキーを作らない
    }
    return keys;
  }

  async function put(store, record) {
    const db = await open();
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(record);
    return done(tx);
  }

  // keys の配列を受け取り、Map(key -> record) を返す（無いものは入らない）
  async function getMany(store, keys) {
    const out = new Map();
    if (!keys.length) return out;
    const db = await open();
    const tx = db.transaction(store, "readonly");
    const os = tx.objectStore(store);
    for (const key of keys) {
      const req = os.get(key);
      req.onsuccess = () => {
        if (req.result) out.set(key, req.result);
      };
    }
    await done(tx);
    return out;
  }

  // 古いものから消して max 件に収める
  async function prune(store, max) {
    const db = await open();
    const tx = db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    const countReq = os.count();
    countReq.onsuccess = () => {
      let excess = countReq.result - max;
      if (excess <= 0) return;
      os.index("ts").openCursor().onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor || excess <= 0) return;
        cursor.delete();
        excess--;
        cursor.continue();
      };
    };
    return done(tx);
  }

  return { keyFor, iconKeys, put, getMany, prune };
})();

// プライベートウィンドウのタブの保存先。ディスクには書かず、storage.session（メモリ）に置く。
// 背景処理（Manifest V3 ではしばらく使わないと止まる）が止まっても消えず、ブラウザを閉じると消える。
// 最後のプライベートウィンドウが閉じたら clear() で消す（background.js）。
// 値は data: URL。キーは "t:<URL>"（サムネイル）と "i:<icons のキー>"（favicon）。
// 古い順に捨てるため、種類ごとにキーの並び（"idx:t" / "idx:i"）を持つ
const TG_PRIV = (() => {
  const MAX = { t: 100, i: 300 }; // Chrome の storage.session は 10MB まで。サムネイル1枚は数十KB
  const store = () => api.storage.session;

  async function setItem(kind, key, value) {
    const idxKey = `idx:${kind}`;
    const got = await store().get(idxKey);
    let idx = (got[idxKey] || []).filter((k) => k !== key);
    idx.push(key);
    const drop = idx.length > MAX[kind] ? idx.slice(0, idx.length - MAX[kind]) : [];
    idx = idx.slice(drop.length);
    if (drop.length) await store().remove(drop.map((k) => `${kind}:${k}`));
    await store().set({ [`${kind}:${key}`]: value, [idxKey]: idx });
  }

  async function getMany(kind, keys) {
    const out = {};
    if (!keys.length) return out;
    const got = await store().get(keys.map((k) => `${kind}:${k}`));
    for (const k of keys) {
      const v = got[`${kind}:${k}`];
      if (v) out[k] = v;
    }
    return out;
  }

  return {
    setThumb: (key, dataUrl) => setItem("t", key, dataUrl),
    setIcon: (key, dataUrl) => setItem("i", key, dataUrl),
    getThumbs: (keys) => getMany("t", keys),
    getIcons: (keys) => getMany("i", keys),
    clear: () => store().clear(),
  };
})();
