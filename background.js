"use strict";

const OVERVIEW_URL = browser.runtime.getURL("overview.html");
const THUMB_WIDTH = 480; // 保存する画像の幅（px）
const MAX_THUMBS = 400; // サムネイルのキャッシュ上限
const MAX_ICONS = 1000; // favicon のキャッシュ上限（キーは1つの favicon につき最大2件）
const LOAD_TIMEOUT = 20000; // 休止タブの読み込みを待つ上限（ms）

let hasAllUrls = false;

async function refreshPermission() {
  hasAllUrls = await browser.permissions.contains({ origins: ["<all_urls>"] });
}
browser.permissions.onAdded.addListener(refreshPermission);
browser.permissions.onRemoved.addListener(refreshPermission);
refreshPermission();
TG_DB.prune("thumbs", MAX_THUMBS).catch((e) => console.warn("prune thumbs failed", e));
TG_DB.prune("icons", MAX_ICONS).catch((e) => console.warn("prune icons failed", e));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function notify(msg) {
  browser.runtime.sendMessage(msg).catch(() => {});
}

function isOverview(tab) {
  return typeof tab.url === "string" && tab.url.startsWith(OVERVIEW_URL);
}

// 撮影してよいタブか。
// - discarded（休止中）は撮らない。中身が無く、読み込ませると「勝手な再読み込み」になる
//   （読み込むのは、一覧で利用者が「読み込んで撮る」を押したときだけ。loadAndCapture）
// - 読み込み中は撮らない（途中の画面が残る）
// - about: / view-source: / 他の拡張のページなどは API 側が拒否するので最初から外す
function isCapturable(tab) {
  if (!tab || tab.discarded || tab.status !== "complete") return false;
  return /^(https?|file):/.test(tab.url || "");
}

// ---- 保存先の振り分け ----
// プライベートウィンドウのタブは、ディスク（IndexedDB）に書かずメモリにだけ持つ。
// 最後のプライベートウィンドウが閉じられたら消す。通常ウィンドウの一覧へは渡さない
const MAX_PRIVATE = 200;
const privThumbs = new Map(); // key -> data: URL
const privIcons = new Map(); // icons のキー -> data: URL

function memSet(map, key, value) {
  map.delete(key); // 挿入順を新しくする（古い順に捨てるため）
  map.set(key, value);
  while (map.size > MAX_PRIVATE) map.delete(map.keys().next().value);
}

async function saveThumb(tab, dataUrl) {
  const key = TG_DB.keyFor(tab.url);
  if (tab.incognito) {
    memSet(privThumbs, key, dataUrl);
  } else {
    const blob = await (await fetch(dataUrl)).blob(); // data: URL のデコードのみ。通信は発生しない
    await TG_DB.put("thumbs", { key, blob, ts: Date.now() });
  }
  notify({ type: "thumb-updated", key, incognito: !!tab.incognito });
}

async function saveIcon(tab, keys, data) {
  if (tab.incognito) {
    for (const key of keys) memSet(privIcons, key, data);
  } else {
    for (const key of keys) await TG_DB.put("icons", { key, data, ts: Date.now() });
  }
  notify({ type: "icon-updated", keys, incognito: !!tab.incognito });
}

browser.windows.onRemoved.addListener(async () => {
  const wins = await browser.windows.getAll();
  if (!wins.some((w) => w.incognito)) {
    privThumbs.clear();
    privIcons.clear();
  }
});

// ---- 撮影キュー（同時に1件ずつ、タブごとに間引く） ----
const timers = new Map();
const queued = new Set();
let chain = Promise.resolve();

function schedule(tabId, delay) {
  clearTimeout(timers.get(tabId));
  timers.set(
    tabId,
    setTimeout(() => {
      timers.delete(tabId);
      enqueue(tabId);
    }, delay)
  );
}

function enqueue(tabId) {
  if (queued.has(tabId)) return chain;
  queued.add(tabId);
  chain = chain
    .then(() => captureNow(tabId))
    .catch((e) => `撮影エラー: ${e && e.message}`)
    .finally(() => queued.delete(tabId));
  return chain;
}

// 結果を文字列で返す（"ok" 以外は撮れなかった理由）
async function captureNow(tabId) {
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch (e) {
    return "タブが閉じられた";
  }
  if (!isCapturable(tab)) {
    if (tab.discarded) return "休止中のまま";
    if (tab.status !== "complete") return "読み込み中";
    return "撮影できない URL";
  }

  const scale = Math.min(1, THUMB_WIDTH / (tab.width || 1280));
  const opts = { format: "jpeg", quality: 70, scale };
  let dataUrl;
  if (tab.active) {
    // 表示中のタブ: activeTab（ショートカット・ボタン押下時に付与）でも撮れる
    dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, opts);
  } else if (hasAllUrls) {
    // 背景のタブ: Firefox 専用の captureTab。タブを前面に出さずに描画する。<all_urls> が要る
    dataUrl = await browser.tabs.captureTab(tab.id, opts);
  } else {
    return "権限なし";
  }

  // 撮影の間に遷移・切り替えが起きていたら捨てる（別ページの画像を保存しないため）
  const after = await browser.tabs.get(tabId).catch(() => null);
  if (!after || after.url !== tab.url) return "撮影中に遷移した";
  if (tab.active && !after.active) return "撮影中に切り替わった";

  await saveThumb(tab, dataUrl);
  return "ok";
}

function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms)]);
}

// ---- favicon のキャッシュ ----
// 読み込み済みのタブに icon-reader.js を注入し、ページ自身の HTTP キャッシュから favicon を読ませる。
// ページ側のキャッシュ（ページと同じ分離区画）を読むので、拡張から直接 fetch するより当たりやすく、
// キャッシュに無ければ失敗するだけで通信は起きない（詳細は icon-reader.js）
const iconTimers = new Map();

function scheduleIcon(tabId, delay) {
  clearTimeout(iconTimers.get(tabId));
  iconTimers.set(
    tabId,
    setTimeout(() => {
      iconTimers.delete(tabId);
      cacheIcon(tabId).catch((e) => console.debug("icon skipped", tabId, e && e.message));
    }, delay)
  );
}

async function cacheIcon(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab || tab.discarded || !tab.favIconUrl) return;
  if (!/^https?:/.test(tab.url || "")) return;

  let data = null;
  if (tab.favIconUrl.startsWith("data:")) {
    data = tab.favIconUrl; // そのまま保存（再起動後にオリジンで引けるように）
  } else if (hasAllUrls && /^https?:/.test(tab.favIconUrl)) {
    await browser.tabs.executeScript(tabId, { file: "/icon-reader.js" }).catch(() => null);
    const res = await browser.tabs
      .sendMessage(tabId, { type: "tabgrid-read-icon", url: tab.favIconUrl })
      .catch(() => null);
    if (typeof res === "string" && res.startsWith("data:")) data = res;
  }
  if (!data) return;

  await saveIcon(tab, TG_DB.iconKeys(tab.url, tab.favIconUrl), data);
}

// ---- 休止タブを読み込んで撮る（一覧で利用者が押したときだけ） ----
const loadQueue = [];
let loading = false;
let loadTotal = 0;
let loadDone = 0;

function requestLoad(ids) {
  if (!hasAllUrls) return; // 背景のまま撮れないなら読み込む意味が無い
  for (const id of ids) {
    if (!loadQueue.includes(id)) {
      loadQueue.push(id);
      loadTotal++;
    }
  }
  notify({ type: "load-progress", done: loadDone, total: loadTotal });
  if (!loading) runLoadQueue();
}

// 条件を満たすまで待つ。時間切れでも最後に見たタブを返す（閉じられたら null）
async function waitTab(tabId, timeout, cond) {
  const end = Date.now() + timeout;
  let t = null;
  do {
    t = await browser.tabs.get(tabId).catch(() => null);
    if (!t || cond(t)) return t;
    await sleep(300);
  } while (Date.now() < end);
  return t;
}

const STABLE_MS = 1500; // 読み込み完了がこの時間続いたら撮る

// 休止しておらず、status が complete のまま stableMs 続くまで待つ。
// 時間切れでも最後に見たタブを返す（閉じられたら null）
async function waitStable(tabId, timeout, stableMs) {
  const end = Date.now() + timeout;
  let since = null;
  let t = null;
  do {
    t = await browser.tabs.get(tabId).catch(() => null);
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

// 「読み込んで撮る」用の撮影。status を問わず、その時点の描画を撮る
async function captureLoaded(tabId) {
  const t = await browser.tabs.get(tabId).catch(() => null);
  if (!t) return "タブが閉じられた";
  if (t.discarded) return "読み込まれなかった";
  const scale = Math.min(1, THUMB_WIDTH / (t.width || 1280));
  try {
    const dataUrl = await browser.tabs.captureTab(tabId, { format: "jpeg", quality: 70, scale });
    const after = await browser.tabs.get(tabId).catch(() => null);
    if (!after || after.url !== t.url) return "撮影中に遷移した";
    await saveThumb(t, dataUrl);
    return t.status === "complete" ? "ok" : "ok（読み込み完了前に撮影）";
  } catch (e) {
    return `撮影エラー: ${e && e.message}`;
  }
}

const log = (...args) => console.warn("[tabgrid]", ...args);

async function loadAndCapture(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) return "タブが閉じられた";
  if (!tab.discarded) return enqueue(tabId);
  if (!/^(https?|file):/.test(tab.url || "")) return "撮影できない URL";

  // 背景のまま読み込む（前面には出さない）
  try {
    await browser.tabs.reload(tabId);
  } catch (e) {
    log("reload に失敗。URL を開き直す", tab.url, e && e.message);
    await browser.tabs.update(tabId, { url: tab.url });
  }
  // reload がエラーにならずに何もしなかった場合（休止のまま）も、URL を開き直す
  let t = await waitTab(tabId, 3000, (x) => !x.discarded);
  if (t && t.discarded) {
    log("reload 後も休止のまま。URL を開き直す", tab.url);
    await browser.tabs.update(tabId, { url: tab.url }).catch(() => {});
  }
  // 読み込み完了の状態が続くまで待つ。完了の直後にリダイレクトやスクリプトで
  // また読み込み中に戻るページがあるため、一度 complete を見ただけでは撮らない
  t = await waitStable(tabId, LOAD_TIMEOUT, STABLE_MS);
  if (!t) return "タブが閉じられた";
  if (t.discarded) return "読み込まれなかった";

  // 待ちきれなかったページ（重い・読み込みが続く）も、その時点の状態で撮る
  const result = await captureLoaded(tabId);
  await cacheIcon(tabId).catch(() => {});

  // 元の休止状態に戻す。途中で利用者が開いたタブはそのまま
  const now = await browser.tabs.get(tabId).catch(() => null);
  if (now && !now.active && !now.discarded) await browser.tabs.discard(tabId).catch(() => {});
  return result;
}

async function runLoadQueue() {
  loading = true;
  while (loadQueue.length) {
    const id = loadQueue.shift();
    let result;
    try {
      result = await loadAndCapture(id);
    } catch (e) {
      result = `エラー: ${e && e.message}`;
    }
    const tab = await browser.tabs.get(id).catch(() => null);
    log("読み込んで撮る:", result, tab ? (tab.incognito ? "(プライベート)" : tab.url) : `(tab ${id})`);
    notify({ type: "load-result", tabId: id, result });
    loadDone++;
    notify({ type: "load-progress", done: loadDone, total: loadTotal });
  }
  loading = false;
  loadDone = 0;
  loadTotal = 0;
}

// ---- 撮影のきっかけ ----
browser.tabs.onUpdated.addListener(
  (tabId, info, tab) => {
    if (info.status === "complete") {
      if (tab.active) schedule(tabId, 600);
      else if (hasAllUrls) schedule(tabId, 1500);
      scheduleIcon(tabId, 1000);
    }
    if (info.favIconUrl) scheduleIcon(tabId, 1000);
  },
  { properties: ["status", "favIconUrl"] }
);

browser.tabs.onActivated.addListener(({ tabId, previousTabId }) => {
  // 切り替えた先のタブを撮り直す。activeTab だけの状態では権限が無く失敗するが、無害
  schedule(tabId, 700);
  // 離れたタブを撮る。直前まで見ていた状態が残るので、後で休止させられても新しい画像が出る
  if (previousTabId != null && hasAllUrls) {
    clearTimeout(timers.get(previousTabId));
    timers.delete(previousTabId);
    enqueue(previousTabId);
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(timers.get(tabId));
  timers.delete(tabId);
  clearTimeout(iconTimers.get(tabId));
  iconTimers.delete(tabId);
});

// ---- 一覧の開閉 ----
async function closeOverview(overviewTab) {
  const prev = Number(new URL(overviewTab.url).searchParams.get("prev"));
  if (prev) await browser.tabs.update(prev, { active: true }).catch(() => {});
  await browser.tabs.remove(overviewTab.id);
}

async function toggle() {
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!active) return;
  if (isOverview(active)) return closeOverview(active);

  // 今見ているタブを先に撮る（ここでは activeTab が有効）
  if (isCapturable(active)) await withTimeout(enqueue(active.id), 1500);

  // 同じウィンドウに古い一覧タブが残っていれば閉じてから作り直す
  const inWindow = await browser.tabs.query({ windowId: active.windowId });
  const stale = inWindow.filter(isOverview).map((t) => t.id);
  if (stale.length) await browser.tabs.remove(stale).catch(() => {});

  await browser.tabs.create({
    url: `${OVERVIEW_URL}?prev=${active.id}`,
    windowId: active.windowId,
    index: active.index + 1,
    openerTabId: active.id,
  });
}

browser.commands.onCommand.addListener((command) => {
  if (command === "toggle-overview") toggle().catch((e) => console.error(e));
});
browser.browserAction.onClicked.addListener(() => toggle().catch((e) => console.error(e)));

// ---- 一覧ページからの依頼 ----
browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === "get-private") {
    // プライベートウィンドウの一覧にだけ、メモリの画像を渡す
    if (!sender.tab || !sender.tab.incognito) return Promise.resolve(null);
    const pick = (map, keys) => {
      const out = {};
      for (const k of Array.isArray(keys) ? keys : []) if (map.has(k)) out[k] = map.get(k);
      return out;
    };
    return Promise.resolve({
      thumbs: pick(privThumbs, msg.thumbKeys),
      icons: pick(privIcons, msg.iconKeys),
    });
  }
  if (msg && msg.type === "load-status") {
    return Promise.resolve(loading ? { done: loadDone, total: loadTotal } : null);
  }
  if (msg && msg.type === "load-cancel") {
    // 待ちの分を捨てる。読み込み中の1件は最後まで進めて休止に戻す
    loadTotal -= loadQueue.length;
    loadQueue.length = 0;
    notify({ type: "load-progress", done: loadDone, total: loadTotal });
    return;
  }
  if (!msg || !Array.isArray(msg.tabIds)) return;
  if (msg.type === "capture-missing") msg.tabIds.forEach((id) => enqueue(id));
  else if (msg.type === "cache-icons") msg.tabIds.forEach((id) => scheduleIcon(id, 0));
  else if (msg.type === "load-and-capture") requestLoad(msg.tabIds);
});
