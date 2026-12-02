"use strict";

// 一覧ページの中心: 画面の部品・状態・設定・権限・データの読み込み・小さな共通関数。
//
// 一覧ページは次の順に読み込む（overview.html）。各ファイルの最上位で動く処理は、それより前のファイルの定義しか使わない。
//   compat.js → db.js → capture.js
//   → overview-core.js   状態・設定・データ（このファイル）
//   → overview-dups.js   重複
//   → overview-render.js 描画
//   → overview-batch.js  一括撮影・表示して撮影
//   → overview-input.js  操作（クリック・ドラッグ・キー）・変化の追従・起動

const OVERVIEW_URL = api.runtime.getURL("overview.html");
const prevTabId = Number(new URLSearchParams(location.search).get("prev")) || null;

// ======== 画面の部品 ========
const $grid = document.getElementById("grid");
const $search = document.getElementById("search");
const $searchClear = document.getElementById("search-clear");
const $size = document.getElementById("size");
const $cols = document.getElementById("cols");
const $order = document.getElementById("order");
const $start = document.getElementById("start");
const $overviewPos = document.getElementById("overview-pos");
const $settings = document.getElementById("settings");
const $showConfirm = document.getElementById("show-confirm");
const $grant = document.getElementById("grant");
const $count = document.getElementById("count");
const $empty = document.getElementById("empty");
const $loadAll = document.getElementById("loadall");
const $progress = document.getElementById("progress");
const $progbar = document.getElementById("progbar");
const $progtext = document.getElementById("progtext");
const $cancel = document.getElementById("cancel");
const $dups = document.getElementById("dups");
const $closeDups = document.getElementById("closedups");

// ======== 状態 ========
let selfTab = null; // この一覧ページのタブ
let tabs = []; // 一覧に出すタブ（タブバーの順）
let permAll = false; // 全サイトへのアクセス許可（<all_urls>）があるか
let dupOnly = false; // 重複しているタブだけを表示中か
let progress = null; // { done, total }（一括撮影の実行中だけ）
const thumbUrls = new Map(); // サムネイルのキー -> blob: URL（プライベートは data: URL）
const iconData = new Map(); // favicon のキー -> data: URL（Firefox のみ）
const requested = new Set(); // 撮影を頼んだタブ ID（同じタブを何度も頼まない）
const requestedIcons = new Set(); // favicon の保存を頼んだタブ ID
const loadFailures = new Map(); // タブ ID -> 一括撮影・表示して撮影が失敗した理由
const cardCache = new Map(); // タブ ID -> { sig, el }（中身が同じカードは作り直さない）
const busyIds = new Set(); // 撮影中のタブ ID（カードに「撮影中…」を重ねる）
const doneIds = new Map(); // 撮影し終えたタブ ID -> 表示を消すタイマー（カードに「✓ 撮影しました」を少しの間重ねる）

// ======== 設定 ========
// overviewPos は背景処理（background.js の toggle）が一覧を開くときに読む
const DEFAULTS = { size: 260, cols: 0, order: "asc", start: "active", overviewPos: "next", skipShowConfirm: false };
const settings = { ...DEFAULTS };

function applySettings() {
  document.documentElement.style.setProperty("--size", `${settings.size}px`);
  $grid.classList.toggle("fixed", settings.cols > 0);
  $grid.style.setProperty("--cols", String(settings.cols || 1));
  $size.value = String(settings.size);
  $cols.value = String(settings.cols);
  $order.value = settings.order;
  $start.value = settings.start;
  $overviewPos.value = settings.overviewPos;
  $showConfirm.checked = !settings.skipShowConfirm;
}

async function loadSettings() {
  const saved = await api.storage.local.get(DEFAULTS);
  settings.size = Number(saved.size) || DEFAULTS.size;
  settings.cols = Number(saved.cols) || 0;
  settings.order = ["asc", "desc", "recent"].includes(saved.order) ? saved.order : DEFAULTS.order;
  settings.start = ["active", "top", "bottom"].includes(saved.start) ? saved.start : DEFAULTS.start;
  settings.overviewPos = ["next", "end"].includes(saved.overviewPos) ? saved.overviewPos : DEFAULTS.overviewPos;
  settings.skipShowConfirm = saved.skipShowConfirm === true;
  applySettings();
}

$size.addEventListener("input", () => {
  settings.size = Number($size.value);
  applySettings();
});
$size.addEventListener("change", () => api.storage.local.set({ size: settings.size }));
$cols.addEventListener("change", () => {
  settings.cols = Number($cols.value);
  applySettings();
  api.storage.local.set({ cols: settings.cols });
});
$order.addEventListener("change", () => {
  settings.order = $order.value;
  api.storage.local.set({ order: settings.order });
  render();
  const focused = cardOf(document.activeElement);
  if (focused) focused.scrollIntoView({ block: "center" });
});
$start.addEventListener("change", () => {
  settings.start = $start.value;
  api.storage.local.set({ start: settings.start });
});
$overviewPos.addEventListener("change", () => {
  settings.overviewPos = $overviewPos.value;
  api.storage.local.set({ overviewPos: settings.overviewPos });
});
// 一括撮影の前の確認（Chrome のみ。確認の画面の「次から表示しない」を元に戻せるように）
document.getElementById("confirm-setting").hidden = CAN_CAPTURE_BACKGROUND;
$showConfirm.addEventListener("change", () => {
  settings.skipShowConfirm = !$showConfirm.checked;
  api.storage.local.set({ skipShowConfirm: settings.skipShowConfirm });
});

// 並び順を当てたタブの配列（tabs はタブバーの順のまま持つ）
function orderedTabs() {
  if (settings.order === "desc") return [...tabs].reverse();
  if (settings.order === "recent") {
    return [...tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  }
  return tabs;
}

// ドラッグで並べ替えられるか。カードの並びがタブバーの順と対応するとき（タブの順・逆順）だけ。
// 最近見た順と重複の表示では、カードの前後とタブの前後が対応しない
function canDrag() {
  return !dupOnly && settings.order !== "recent";
}

// ======== 権限 ========
async function refreshPermission() {
  permAll = await hasAllUrls();
  $grant.hidden = permAll;
}

// 画面の固定の文言を訳す（overview.html の data-i18n）。ほかのファイルが文言を上書きする前に行う
document.documentElement.lang = api.i18n.getUILanguage();
document.title = t("overviewTitle");
applyI18n(document);

// Firefox は見ていないタブも撮れるようになる。Chrome は「切り替えたタブ」を撮れるようになるだけ
$grant.textContent = t(CAN_CAPTURE_BACKGROUND ? "grantAll" : "grantSwitch");
$grant.title = t(CAN_CAPTURE_BACKGROUND ? "grantAllTitle" : "grantSwitchTitle");
$loadAll.title = t(CAN_CAPTURE_BACKGROUND ? "loadAllUnloadedTitle" : "loadAllMissingTitle");

$grant.addEventListener("click", () => {
  // permissions.request はユーザー操作のハンドラ内で同期的に呼ぶ必要がある
  api.permissions.request({ origins: ["<all_urls>"] }).then(async (granted) => {
    if (!granted) return;
    await refreshPermission();
    requested.clear();
    requestMissing();
  });
});

// ======== データ ========
async function refresh() {
  const all = await api.tabs.query({ windowId: selfTab.windowId });
  tabs = all.filter((t) => t.id !== selfTab.id && !t.hidden && !(t.url || "").startsWith(OVERVIEW_URL));
  const missing = tabs.map((t) => TG_DB.keyFor(t.url)).filter((k) => !thumbUrls.has(k));
  const iconMissing = new Set();
  for (const t of tabs) {
    for (const k of TG_DB.iconKeys(t.url, t.favIconUrl)) if (!iconData.has(k)) iconMissing.add(k);
  }

  if (selfTab.incognito) {
    // プライベートウィンドウ: ディスクの DB は使わず、メモリ（storage.session）から読む
    const thumbs = await TG_PRIV.getThumbs(missing).catch(() => ({}));
    for (const [key, d] of Object.entries(thumbs)) thumbUrls.set(key, d);
    if (!HAS_FAVICON_API) {
      const icons = await TG_PRIV.getIcons([...iconMissing]).catch(() => ({}));
      for (const [key, d] of Object.entries(icons)) iconData.set(key, d);
    }
  } else {
    const recs = await TG_DB.getMany("thumbs", missing);
    for (const [key, rec] of recs) thumbUrls.set(key, URL.createObjectURL(rec.blob));
    if (!HAS_FAVICON_API) {
      const icons = await TG_DB.getMany("icons", [...iconMissing]);
      for (const [key, rec] of icons) iconData.set(key, rec.data);
    }
  }
  render();
}

// サムネイル・favicon が無く、取れる状態のタブを背景処理へ頼む
function requestMissing() {
  const loaded = tabs.filter((t) => !t.discarded && t.status === "complete" && isCapturableUrl(t.url));

  if (!HAS_FAVICON_API) {
    const iconIds = loaded
      .filter((t) => t.favIconUrl && !iconFor(t) && !requestedIcons.has(t.id))
      .map((t) => t.id);
    if (iconIds.length) {
      iconIds.forEach((id) => requestedIcons.add(id));
      notify({ type: MSG.CACHE_ICONS, tabIds: iconIds });
    }
  }

  if (!CAN_CAPTURE_BACKGROUND || !permAll) return;
  const ids = loaded
    .filter((t) => !thumbUrls.has(TG_DB.keyFor(t.url)) && !requested.has(t.id))
    .map((t) => t.id);
  if (!ids.length) return;
  ids.forEach((id) => requested.add(id));
  notify({ type: MSG.CAPTURE_MISSING, tabIds: ids });
}

let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh().then(requestMissing).catch(console.error), 120);
}

// 画像の更新を反映する。自分と同じ種類（通常／プライベート）のウィンドウの分だけ受け取る
function applyUpdate(msg) {
  if (!msg || !!msg.incognito !== !!(selfTab && selfTab.incognito)) return;
  if (msg.type === MSG.THUMB_UPDATED) {
    const old = thumbUrls.get(msg.key);
    if (old && old.startsWith("blob:")) URL.revokeObjectURL(old);
    thumbUrls.delete(msg.key);
    scheduleRefresh();
  } else if (msg.type === MSG.ICON_UPDATED && Array.isArray(msg.keys)) {
    msg.keys.forEach((k) => iconData.delete(k));
    scheduleRefresh();
  }
}

// ======== 小さな共通関数 ========
function hostOf(url) {
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(":", "");
  } catch (e) {
    return url || "";
  }
}

function matches(tab, terms) {
  if (!terms.length) return true;
  const hay = `${tab.title || ""} ${tab.url || ""}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

// 外部への通信をしないため、favicon は外の URL を使わない。
//   Chrome:  ブラウザが保存している favicon を _favicon/ で読む（拡張内の URL。通信なし）
//   Firefox: タブが data: で持っていればそれ、無ければ保存したもの（favicon の URL → オリジンの順）
function iconFor(tab) {
  if (HAS_FAVICON_API) return /^https?:/.test(tab.url || "") ? faviconApiUrl(tab.url) : null;
  if (tab.favIconUrl && tab.favIconUrl.startsWith("data:")) return tab.favIconUrl;
  for (const k of TG_DB.iconKeys(tab.url, tab.favIconUrl)) {
    const d = iconData.get(k);
    if (d) return d;
  }
  return null;
}

// 一覧を開く前に見ていたタブ（無ければ最近見たタブ）
function activeId() {
  if (prevTabId && tabs.some((t) => t.id === prevTabId)) return prevTabId;
  let best = null;
  for (const t of tabs) if (!best || (t.lastAccessed || 0) > (best.lastAccessed || 0)) best = t;
  return best ? best.id : null;
}

function cards() {
  return [...$grid.querySelectorAll(".card")];
}

function cardOf(el) {
  return el && el.closest ? el.closest(".card") : null;
}

// 一覧を閉じる。targetId があれば、そのタブへ切り替えてから閉じる
async function leave(targetId) {
  if (targetId != null) await api.tabs.update(targetId, { active: true }).catch(() => {});
  await api.tabs.remove(selfTab.id);
}
