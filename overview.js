"use strict";

const OVERVIEW_URL = api.runtime.getURL("overview.html");
const prevTabId = Number(new URLSearchParams(location.search).get("prev")) || null;

const $grid = document.getElementById("grid");
const $search = document.getElementById("search");
const $size = document.getElementById("size");
const $cols = document.getElementById("cols");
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

let dupOnly = false;

let selfTab = null;
let tabs = [];
let permAll = false; // 全サイトへのアクセス許可（<all_urls>）があるか
let progress = null; // { done, total }（休止タブの読み込み中だけ）
const thumbUrls = new Map(); // key -> blob: URL
const iconData = new Map(); // icons のキー -> data: URL
const requested = new Set(); // 撮影を頼んだタブ ID（同じタブを何度も頼まない）
const requestedIcons = new Set(); // favicon の保存を頼んだタブ ID
const loadFailures = new Map(); // タブ ID -> 「読み込んで撮る」が失敗した理由
const cardCache = new Map(); // タブ ID -> { sig, el }（中身が同じカードは作り直さない）
const DEFAULTS = { size: 260, cols: 0, order: "asc", start: "active", skipShowConfirm: false };
const settings = { ...DEFAULTS };
const $order = document.getElementById("order");
const $start = document.getElementById("start");

// ---- 設定 ----
function applySettings() {
  document.documentElement.style.setProperty("--size", `${settings.size}px`);
  $grid.classList.toggle("fixed", settings.cols > 0);
  $grid.style.setProperty("--cols", String(settings.cols || 1));
  $size.value = String(settings.size);
  $cols.value = String(settings.cols);
  $order.value = settings.order;
  $start.value = settings.start;
}

async function loadSettings() {
  const saved = await api.storage.local.get(DEFAULTS);
  settings.size = Number(saved.size) || DEFAULTS.size;
  settings.cols = Number(saved.cols) || 0;
  settings.order = ["asc", "desc", "recent"].includes(saved.order) ? saved.order : DEFAULTS.order;
  settings.start = ["active", "top", "bottom"].includes(saved.start) ? saved.start : DEFAULTS.start;
  settings.skipShowConfirm = saved.skipShowConfirm === true;
  applySettings();
}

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

// 並び順を当てたタブの配列（tabs はタブバーの順のまま持つ）
function orderedTabs() {
  if (settings.order === "desc") return [...tabs].reverse();
  if (settings.order === "recent") {
    return [...tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  }
  return tabs;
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

// ---- 権限 ----
async function refreshPermission() {
  permAll = await hasAllUrls();
  $grant.hidden = permAll;
}

// Firefox は見ていないタブも撮れるようになる。Chrome は「切り替えたタブ」を撮れるようになるだけ
if (!CAN_CAPTURE_BACKGROUND) {
  $grant.textContent = "切り替えたタブを自動で撮影する…";
  $grant.title = "タブを切り替えるたびに、そのタブのサムネイルを撮れるようにします。全サイトへのアクセス許可が要ります";
  $loadAll.title =
    "画像の無いタブを1枚ずつ表示して撮影し、最後に一覧へ戻ります。休止中だったタブは休止に戻します。途中で別のタブを開くと止まります";
}
$grant.addEventListener("click", () => {
  // permissions.request はユーザー操作のハンドラ内で同期的に呼ぶ必要がある
  api.permissions.request({ origins: ["<all_urls>"] }).then(async (granted) => {
    if (!granted) return;
    await refreshPermission();
    requested.clear();
    requestMissing();
  });
});

// ---- データ ----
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

// サムネイル・favicon が無く、取れる状態の背景タブを背景ページへ頼む
function requestMissing() {
  const loaded = tabs.filter((t) => !t.discarded && t.status === "complete" && isCapturableUrl(t.url));

  if (!HAS_FAVICON_API) {
    const iconIds = loaded
      .filter((t) => t.favIconUrl && !iconFor(t) && !requestedIcons.has(t.id))
      .map((t) => t.id);
    if (iconIds.length) {
      iconIds.forEach((id) => requestedIcons.add(id));
      notify({ type: "cache-icons", tabIds: iconIds });
    }
  }

  if (!CAN_CAPTURE_BACKGROUND || !permAll) return;
  const ids = loaded
    .filter((t) => !thumbUrls.has(TG_DB.keyFor(t.url)) && !requested.has(t.id))
    .map((t) => t.id);
  if (!ids.length) return;
  ids.forEach((id) => requested.add(id));
  notify({ type: "capture-missing", tabIds: ids });
}

// ---- 休止タブを読み込んで撮る（Firefox のみ。利用者が押したときだけ） ----
// 一覧ページの中で行う。背景処理は Manifest V3 ではしばらくすると止まるため、長い処理を置かない。
// 一覧を閉じると途中で止まる（読み込み中だった1件は読み込まれたまま残る）
const LOAD_TIMEOUT = 20000; // 読み込みを待つ上限（ms）
const STABLE_MS = 1500; // 読み込み完了がこの時間続いたら撮る
const loadQueue = [];
let loading = false;
let loadTotal = 0;
let loadDone = 0;

// 権限が無ければ先に許可を求める
// （permissions.request はクリックの中で同期的に呼ぶ必要があるので、await を挟まずに呼ぶ）
function loadAndCapture(ids) {
  if (!ids.length || showing) return;
  const ready = permAll ? Promise.resolve(true) : api.permissions.request({ origins: ["<all_urls>"] });
  ready.then(async (ok) => {
    if (!ok) return;
    await refreshPermission();
    for (const id of ids) {
      if (!loadQueue.includes(id)) {
        loadQueue.push(id);
        loadTotal++;
      }
    }
    setProgress({ done: loadDone, total: loadTotal });
    if (!loading) runLoadQueue();
  });
}

async function runLoadQueue() {
  loading = true;
  $cancel.disabled = false;
  const rediscard = []; // Chrome: 撮り終えてから休止へ戻すタブ
  while (loadQueue.length) {
    const id = loadQueue.shift();
    let result;
    try {
      // Firefox は前面に出さずに読み込んで撮る。Chrome は1枚ずつ前面に出して撮る
      result = CAN_CAPTURE_BACKGROUND ? await loadOne(id) : await showOne(id, rediscard);
    } catch (e) {
      result = `エラー: ${e && e.message}`;
    }
    // 撮影中に利用者が別のタブを開いたら、取り合わないように残りをやめる
    if (String(result).includes("切り替わった")) {
      loadTotal -= loadQueue.length;
      loadQueue.length = 0;
    }
    if (String(result).startsWith("ok")) loadFailures.delete(id);
    else loadFailures.set(id, String(result));
    const tab = await api.tabs.get(id).catch(() => null);
    // 記録だけ。console.warn にすると Chrome の chrome://extensions の「エラー」に並ぶので使わない
    // （失敗の理由はカードにも出る）
    const where = tab ? (tab.incognito ? "(プライベート)" : tab.url) : `(tab ${id})`;
    if (String(result).startsWith("ok")) console.debug("[tabgrid] 撮影:", result, where);
    else console.log("[tabgrid] 撮影できなかった:", result, where);
    loadDone++;
    setProgress({ done: loadDone, total: loadTotal });
    scheduleRefresh();
  }
  if (!CAN_CAPTURE_BACKGROUND) await finishShowing(rediscard);
  loading = false;
  loadDone = 0;
  loadTotal = 0;
  setProgress(null);
}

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

// 休止しておらず、status が complete のまま stableMs 続くまで待つ。
// 完了の直後にリダイレクトやスクリプトでまた読み込み中に戻るページがあるため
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

// 結果を文字列で返す（"ok" で始まらなければ撮れなかった理由）
async function loadOne(tabId) {
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return "タブが閉じられた";
  if (!isCapturableUrl(tab.url)) return "撮影できない URL";
  const wasDiscarded = tab.discarded;

  if (wasDiscarded) {
    // 前面には出さずに読み込む
    try {
      await api.tabs.reload(tabId);
    } catch (e) {
      await api.tabs.update(tabId, { url: tab.url });
    }
    // reload がエラーにならずに何もしなかった場合（休止のまま）も、URL を開き直す
    const t = await waitTab(tabId, 3000, (x) => !x.discarded);
    if (t && t.discarded) await api.tabs.update(tabId, { url: tab.url }).catch(() => {});
  }
  const t = await waitStable(tabId, LOAD_TIMEOUT, STABLE_MS);
  if (!t) return "タブが閉じられた";
  if (t.discarded) return "読み込まれなかった";

  // 待ちきれなかったページ（重い・読み込みが続く）も、その時点の状態で撮る
  let result;
  try {
    const dataUrl = await TG_CAP.grab(t, { allowBackground: true });
    const after = await api.tabs.get(tabId).catch(() => null);
    if (!dataUrl) result = "撮影できなかった";
    else if (!after || after.url !== t.url) result = "撮影中に遷移した";
    else {
      applyUpdate(await TG_CAP.save(t, dataUrl)); // 自分の送った通知は自分に届かないので直接反映
      result = t.status === "complete" ? "ok" : "ok（読み込み完了前に撮影）";
    }
  } catch (e) {
    result = `撮影エラー: ${e && e.message}`;
  }
  const iconMsg = await TG_CAP.cacheIcon(t).catch(() => null);
  if (iconMsg) applyUpdate(iconMsg);

  // 元の休止状態に戻す。途中で利用者が開いたタブはそのまま
  if (wasDiscarded) {
    const now = await api.tabs.get(tabId).catch(() => null);
    if (now && !now.active && !now.discarded) await api.tabs.discard(tabId).catch(() => {});
  }
  return result;
}

// ---- 表示して撮影（Chrome のみ。利用者が押したときだけ） ----
// タブを一度前面に出し、表示が落ち着いたら撮って一覧へ戻る。
// 休止中だったタブは前面に出すと読み込まれるので、撮影後に休止へ戻す。
// 一覧ページから撮るには全サイトへのアクセス許可が要る（activeTab は拡張のボタン・ショートカットでしか付かない）
let showing = false;

function showAndCapture(tabId) {
  if (CAN_CAPTURE_BACKGROUND || showing || loading) return;
  const ready = permAll ? Promise.resolve(true) : api.permissions.request({ origins: ["<all_urls>"] });
  ready.then(async (ok) => {
    if (!ok || showing || loading) return;
    await refreshPermission();
    showing = true;
    const rediscard = [];
    let result;
    try {
      result = await showOne(tabId, rediscard);
    } catch (e) {
      result = `エラー: ${e && e.message}`;
    } finally {
      await finishShowing(rediscard);
      showing = false;
    }
    if (String(result).startsWith("ok")) loadFailures.delete(tabId);
    else loadFailures.set(tabId, String(result));
    scheduleRefresh();
  });
}

// 一覧へ戻してから、休止中だったタブを休止に戻す（表示中のタブは休止できない）
async function finishShowing(rediscard) {
  await api.tabs.update(selfTab.id, { active: true }).catch(() => {});
  for (const id of rediscard) {
    const t = await api.tabs.get(id).catch(() => null);
    if (t && !t.active && !t.discarded) await api.tabs.discard(id).catch(() => {});
  }
}

// 1枚を前面に出して撮る。休止中だったタブは rediscard に入れる（戻すのは finishShowing）。
// 結果を文字列で返す（"ok" で始まらなければ撮れなかった理由）
async function showOne(tabId, rediscard) {
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return "タブが閉じられた";
  if (!isCapturableUrl(tab.url)) return "撮影できない URL";
  const wasDiscarded = tab.discarded;
  if (wasDiscarded) rediscard.push(tabId);
  await api.tabs.update(tabId, { active: true });
  // 読み込み済みのタブは描画を待つだけでよい。休止中だったタブは読み込みが落ち着くまで待つ
  const t =
    !wasDiscarded && tab.status === "complete"
      ? await sleep(400).then(() => api.tabs.get(tabId).catch(() => null))
      : await waitStable(tabId, LOAD_TIMEOUT, STABLE_MS);
  if (!t) return "タブが閉じられた";
  if (!t.active) return "撮影前に切り替わった";
  await sleep(300); // 描画が落ち着くのを待つ

  let result;
  try {
    const dataUrl = await TG_CAP.grab(t, { allowBackground: false });
    const after = await api.tabs.get(tabId).catch(() => null);
    if (!dataUrl) result = "撮影できなかった";
    else if (!after || !after.active) result = "撮影中に切り替わった";
    else if (after.url !== t.url) result = "撮影中に遷移した";
    else {
      applyUpdate(await TG_CAP.save(t, dataUrl)); // 自分の送った通知は自分に届かないので直接反映
      result = t.status === "complete" ? "ok" : "ok（読み込み完了前に撮影）";
    }
  } catch (e) {
    result = `撮影エラー: ${e && e.message}`;
  }
  return result;
}

// 一括撮影の対象。Firefox は休止タブのうち画像の無いもの。
// Chrome は見ていないタブを撮れないので、休止に関係なく画像の無いタブすべて
function discardedWithoutThumb() {
  return tabs.filter(
    (t) =>
      (CAN_CAPTURE_BACKGROUND ? t.discarded : true) &&
      isCapturableUrl(t.url) &&
      !thumbUrls.has(TG_DB.keyFor(t.url))
  );
}

// Chrome の一括撮影はタブが次々に前面に出て「画面を乗っ取られた」ように見えるので、先に確認を出す。
// 「撮影を始める」のクリックの中で loadAndCapture を呼ぶ（許可の要求はクリックの中でしか出せないため）
const $confirm = document.getElementById("confirm");
const $confirmSkip = document.getElementById("confirm-skip");

$loadAll.addEventListener("click", () => {
  const targets = discardedWithoutThumb();
  if (CAN_CAPTURE_BACKGROUND || settings.skipShowConfirm) {
    loadAndCapture(targets.map((t) => t.id));
    return;
  }
  const slow = targets.filter((t) => t.discarded).length;
  const sec = Math.ceil((targets.length - slow) * 1.2 + slow * 4); // 読み込み済み 約1秒、休止中 数秒
  document.getElementById("confirm-count").textContent = String(targets.length);
  document.getElementById("confirm-time").textContent =
    sec < 60 ? `約${sec}秒` : `約${Math.round(sec / 60)}分`;
  $confirmSkip.checked = false;
  $confirm.showModal();
});

document.getElementById("confirm-cancel").addEventListener("click", () => $confirm.close());
document.getElementById("confirm-ok").addEventListener("click", () => {
  $confirm.close();
  if ($confirmSkip.checked) {
    settings.skipShowConfirm = true;
    api.storage.local.set({ skipShowConfirm: true });
  }
  loadAndCapture(discardedWithoutThumb().map((t) => t.id));
});

// 進み具合は即座に出す（タブ一覧の再描画を待たない）
function renderProgress() {
  $progress.hidden = !progress;
  if (!progress) return;
  $progbar.max = Math.max(1, progress.total);
  $progbar.value = progress.done;
  $progtext.textContent = `撮影中 ${progress.done} / ${progress.total}`;
}

function setProgress(p) {
  progress = p && p.total > 0 && p.done < p.total ? { done: p.done, total: p.total } : null;
  renderProgress();
  $loadAll.hidden = !!progress || discardedWithoutThumb().length === 0;
}

$cancel.addEventListener("click", () => {
  // 待ちの分を捨てる。読み込み中の1件は最後まで進めて休止に戻す
  $cancel.disabled = true;
  loadTotal -= loadQueue.length;
  loadQueue.length = 0;
  $progtext.textContent = "中止しています…（読み込み中の1件が終わるまで）";
});

let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh().then(requestMissing).catch(console.error), 120);
}

// ---- 描画 ----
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

function faviconEl(tab, cls) {
  const src = iconFor(tab);
  if (!src) return null;
  const img = document.createElement("img");
  if (cls) img.className = cls;
  img.src = src;
  img.alt = "";
  return img;
}

// ---- 重複 ----
// 同じ URL（# 以下を除く）のタブをまとめる。2つ以上あるものだけを、タブの並び順で返す
function duplicateGroups(list = tabs) {
  const byKey = new Map();
  for (const t of list) {
    const k = TG_DB.keyFor(t.url);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(t);
  }
  return [...byKey.values()].filter((g) => g.length > 1);
}

// グループの中で残すタブ: 元のアクティブタブ → ピン留め → 休止していない最近見たもの → 最近見たもの
function keeperOf(group) {
  const aid = activeId();
  const score = (t) => [t.id === aid, !!t.pinned, !t.discarded, t.lastAccessed || 0];
  return group.reduce((best, t) => {
    const a = score(t);
    const b = score(best);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? t : best;
    }
    return best;
  });
}

function tabsToClose(groups) {
  return groups.flatMap((g) => {
    const keep = keeperOf(g);
    return g.filter((t) => t !== keep && !t.pinned).map((t) => t.id);
  });
}

$dups.addEventListener("click", () => {
  dupOnly = !dupOnly;
  disarmCloseDups();
  render();
});

// 2回押しで実行（1回目で件数を見せる）
let armTimer = null;
function disarmCloseDups() {
  clearTimeout(armTimer);
  $closeDups.classList.remove("armed");
}

$closeDups.addEventListener("click", () => {
  const ids = tabsToClose(duplicateGroups());
  if (!ids.length) return;
  if (!$closeDups.classList.contains("armed")) {
    $closeDups.classList.add("armed");
    $closeDups.textContent = `${ids.length} 個のタブを閉じます。もう一度押すと実行`;
    armTimer = setTimeout(() => {
      disarmCloseDups();
      render();
    }, 4000);
    return;
  }
  disarmCloseDups();
  api.tabs.remove(ids);
});

function activeId() {
  if (prevTabId && tabs.some((t) => t.id === prevTabId)) return prevTabId;
  let best = null;
  for (const t of tabs) if (!best || (t.lastAccessed || 0) > (best.lastAccessed || 0)) best = t;
  return best ? best.id : null;
}

function buildCard(tab, isActive, dupCount, groupStart) {
  const card = document.createElement("div");
  card.className = "card" + (isActive ? " active" : "") + (groupStart ? " group-start" : "");
  card.draggable = canDrag();
  card.tabIndex = -1;
  card.dataset.id = String(tab.id);
  card.setAttribute("role", "option");
  card.setAttribute("aria-selected", String(isActive));
  card.title = `${tab.title || ""}\n${tab.url || ""}`;

  const thumb = document.createElement("div");
  thumb.className = "thumb";
  const src = thumbUrls.get(TG_DB.keyFor(tab.url));
  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    img.draggable = false;
    thumb.append(img);
  } else {
    const ph = document.createElement("div");
    ph.className = "ph";
    const letter = document.createElement("div");
    letter.className = "ph-letter";
    const fav = faviconEl(tab);
    if (fav) letter.append(fav);
    else letter.textContent = (hostOf(tab.url).replace(/^www\./, "")[0] || "?").toUpperCase();
    const host = document.createElement("div");
    host.className = "ph-host";
    host.textContent = hostOf(tab.url);
    ph.append(letter, host);
    if (CAN_CAPTURE_BACKGROUND && tab.discarded && isCapturableUrl(tab.url)) {
      const load = document.createElement("button");
      load.className = "load";
      load.type = "button";
      load.textContent = "読み込んで撮る";
      load.title = "タブを切り替えずに読み込み、撮影してから休止に戻します";
      ph.append(load);
    } else if (!CAN_CAPTURE_BACKGROUND && isCapturableUrl(tab.url)) {
      // Chrome は見ていないタブを撮れないので、押されたときだけ一度表示して撮る
      const show = document.createElement("button");
      show.className = "load show";
      show.type = "button";
      show.textContent = "表示して撮影";
      show.title = "このタブを一度表示して撮影し、一覧に戻ります（休止中なら撮影後に休止へ戻します）";
      ph.append(show);
    }
    thumb.append(ph);
  }

  let badge = null;
  const failure = loadFailures.get(tab.id);
  if (failure && !src) badge = `撮影失敗: ${failure}`;
  else if (tab.discarded) badge = "休止中";
  else if (!isCapturableUrl(tab.url)) badge = "プレビュー不可";
  else if (!src && !(CAN_CAPTURE_BACKGROUND && permAll)) badge = "未撮影";
  if (tab.pinned) badge = badge ? `📌 ${badge}` : "📌";
  if (badge) {
    const b = document.createElement("span");
    b.className = "badge";
    b.textContent = badge;
    thumb.append(b);
  }

  if (dupCount > 1) {
    const d = document.createElement("button");
    d.type = "button";
    d.className = "dup";
    d.textContent = `重複 ×${dupCount}`;
    d.title = dupOnly ? "重複の表示を解除" : "重複しているタブだけを表示";
    thumb.append(d);
  }

  const close = document.createElement("button");
  close.className = "close";
  close.type = "button";
  close.title = "タブを閉じる";
  close.setAttribute("aria-label", "タブを閉じる");
  close.textContent = "×";
  thumb.append(close);

  const meta = document.createElement("div");
  meta.className = "meta";
  const fav = faviconEl(tab, "fav");
  if (fav) meta.append(fav);
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = tab.title || tab.url || "(無題)";
  meta.append(title);

  const url = document.createElement("div");
  url.className = "url";
  url.textContent = tab.url || "";

  card.append(thumb, meta, url);
  return card;
}

function render() {
  const focusedId = document.activeElement && document.activeElement.dataset
    ? document.activeElement.dataset.id
    : null;
  const terms = $search.value.toLowerCase().split(/\s+/).filter(Boolean);
  const aid = activeId();
  const ordered = orderedTabs();
  const groups = duplicateGroups(ordered);
  const dupCount = new Map();
  for (const g of groups) for (const t of g) dupCount.set(t.id, g.length);

  // 重複の表示では URL ごとにまとめ、各グループを新しい行から始める
  let shown;
  const groupStarts = new Set();
  if (dupOnly) {
    shown = [];
    for (const g of groups) {
      const hit = g.filter((t) => matches(t, terms));
      if (!hit.length) continue;
      groupStarts.add(hit[0].id);
      shown.push(...hit);
    }
  } else {
    shown = ordered.filter((t) => matches(t, terms));
  }

  // 中身が変わったカードだけ作り直す。毎回全部作り直すと、画像が描き直されてちらつき、
  // フォーカスを戻すたびに画面がそのカードまでスクロールしていた（一括撮影中に目立つ）
  const next = shown.map((t) => {
    const isActive = t.id === aid;
    const dc = dupCount.get(t.id) || 1;
    const gs = groupStarts.has(t.id);
    const sig = JSON.stringify([
      t.title, t.url, t.discarded, t.pinned,
      thumbUrls.get(TG_DB.keyFor(t.url)) || "", iconFor(t) || "",
      isActive, dc, gs, loadFailures.get(t.id) || "", permAll, dupOnly, canDrag(),
    ]);
    const cached = cardCache.get(t.id);
    if (cached && cached.sig === sig) return cached.el;
    const el = buildCard(t, isActive, dc, gs);
    cardCache.set(t.id, { sig, el });
    return el;
  });
  const liveIds = new Set(tabs.map((t) => t.id));
  for (const id of cardCache.keys()) if (!liveIds.has(id)) cardCache.delete(id);

  const current = [...$grid.children];
  const sameOrder =
    current.length === next.length && current.every((el, i) => el.dataset.id === next[i].dataset.id);
  if (sameOrder) {
    // 並びが同じなら、変わったカードだけ差し替える（スクロール位置はそのまま）
    current.forEach((el, i) => {
      if (el !== next[i]) el.replaceWith(next[i]);
    });
  } else {
    const y = window.scrollY;
    $grid.replaceChildren(...next);
    window.scrollTo(0, y);
  }
  $grid.classList.toggle("dup-mode", dupOnly);

  const extra = groups.reduce((n, g) => n + g.length - 1, 0);
  $dups.hidden = extra === 0 && !dupOnly;
  $dups.setAttribute("aria-pressed", String(dupOnly));
  $dups.textContent = dupOnly ? "重複のみ表示中（解除）" : `重複（${extra}）`;
  const closable = tabsToClose(groups).length;
  $closeDups.hidden = !dupOnly || closable === 0;
  if (!$closeDups.classList.contains("armed")) $closeDups.textContent = `重複を閉じる（${closable}）`;
  $empty.textContent = dupOnly ? "重複したタブはありません" : "一致するタブはありません";

  $count.textContent = terms.length || dupOnly ? `${shown.length} / ${tabs.length}` : `${tabs.length} タブ`;
  renderProgress();
  $empty.hidden = shown.length > 0;
  const pending = discardedWithoutThumb().length;
  $loadAll.hidden = pending === 0 || !!progress;
  $loadAll.textContent = CAN_CAPTURE_BACKGROUND ? `休止タブを撮影（${pending}）` : `未撮影のタブを撮影（${pending}）`;

  // 差し替えでフォーカスが外れたときだけ戻す。スクロールはさせない
  if (focusedId && !(document.activeElement && document.activeElement.dataset.id === focusedId)) {
    const again = $grid.querySelector(`.card[data-id="${focusedId}"]`);
    if (again) again.focus({ preventScroll: true });
  }

  // 使われなくなった blob: URL を解放
  const live = new Set(tabs.map((t) => TG_DB.keyFor(t.url)));
  for (const [key, u] of thumbUrls) {
    if (!live.has(key)) {
      if (u.startsWith("blob:")) URL.revokeObjectURL(u);
      thumbUrls.delete(key);
    }
  }
}

// ---- 操作 ----
async function leave(targetId) {
  if (targetId != null) await api.tabs.update(targetId, { active: true }).catch(() => {});
  await api.tabs.remove(selfTab.id);
}

function cards() {
  return [...$grid.querySelectorAll(".card")];
}

function cardOf(el) {
  return el && el.closest ? el.closest(".card") : null;
}

$grid.addEventListener("click", (ev) => {
  const card = cardOf(ev.target);
  if (!card) return;
  const id = Number(card.dataset.id);
  if (ev.target.closest(".close")) {
    ev.stopPropagation();
    api.tabs.remove(id);
    return;
  }
  if (ev.target.closest(".dup")) {
    // 重複の表示へ切り替え（表示中なら解除）、押したタブのところへ移る
    ev.stopPropagation();
    dupOnly = !dupOnly;
    disarmCloseDups();
    render();
    const again = $grid.querySelector(`.card[data-id="${id}"]`);
    if (again) {
      again.focus();
      again.scrollIntoView({ block: "center" });
    }
    return;
  }
  if (ev.target.closest(".show")) {
    ev.stopPropagation();
    showAndCapture(id);
    return;
  }
  if (ev.target.closest(".load")) {
    ev.stopPropagation();
    loadAndCapture([id]);
    return;
  }
  leave(id);
});

// 中クリックで閉じる
$grid.addEventListener("auxclick", (ev) => {
  const card = cardOf(ev.target);
  if (card && ev.button === 1) {
    ev.preventDefault();
    api.tabs.remove(Number(card.dataset.id));
  }
});

// ---- ドラッグで並べ替え ----
// カードの並びがタブバーの順と対応するとき（タブの順・逆順）だけ使える。
// 最近見た順と重複の表示では、カードの前後とタブの前後が対応しないので使わない
function canDrag() {
  return !dupOnly && settings.order !== "recent";
}

let dragId = null;
let dropMark = null; // { el, side: "before" | "after" }

function clearDropMark() {
  if (dropMark) dropMark.el.classList.remove("drop-before", "drop-after");
  dropMark = null;
}

$grid.addEventListener("dragstart", (ev) => {
  const card = cardOf(ev.target);
  if (!card || !canDrag()) return;
  dragId = Number(card.dataset.id);
  ev.dataTransfer.effectAllowed = "move";
  ev.dataTransfer.setData("application/x-tabgrid-tab", String(dragId)); // Firefox は setData が無いとドラッグを始めない
  card.classList.add("dragging");
});

$grid.addEventListener("dragover", (ev) => {
  if (dragId == null) return; // 外から持ち込まれたもの（リンク等）は受けない
  const card = cardOf(ev.target);
  if (!card || Number(card.dataset.id) === dragId) {
    clearDropMark();
    return;
  }
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "move";
  const r = card.getBoundingClientRect();
  const side = ev.clientX < r.left + r.width / 2 ? "before" : "after";
  if (dropMark && dropMark.el === card && dropMark.side === side) return;
  clearDropMark();
  card.classList.add(side === "before" ? "drop-before" : "drop-after");
  dropMark = { el: card, side };
});

$grid.addEventListener("drop", (ev) => {
  if (dragId == null || !dropMark) return;
  ev.preventDefault();
  const moving = tabs.find((t) => t.id === dragId);
  const target = tabs.find((t) => t.id === Number(dropMark.el.dataset.id));
  // 画面の前後をタブバーの前後に直す（逆順では反対になる）
  let before = dropMark.side === "before";
  if (settings.order === "desc") before = !before;
  clearDropMark();
  if (!moving || !target) return;
  // tabs.move の index は「移動後の位置」。前から後ろへ動かすときは自分が抜ける分を引く
  let index = before ? target.index : target.index + 1;
  if (moving.index < index) index--;
  if (index !== moving.index) {
    api.tabs.move(moving.id, { index }).catch((e) => console.warn("move failed", e));
  }
});

$grid.addEventListener("dragend", () => {
  clearDropMark();
  const card = dragId != null ? $grid.querySelector(`.card[data-id="${dragId}"]`) : null;
  if (card) card.classList.remove("dragging");
  dragId = null;
});

function columnsInGrid(list) {
  if (!list.length) return 1;
  const top = list[0].offsetTop;
  let n = 0;
  while (n < list.length && list[n].offsetTop === top) n++;
  return Math.max(1, n);
}

function moveFocus(from, dir) {
  const list = cards();
  if (!list.length) return;
  const i = Math.max(0, list.indexOf(from));
  const cols = columnsInGrid(list);
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[dir];
  const next = list[Math.min(list.length - 1, Math.max(0, i + step))];
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}

document.addEventListener("keydown", (ev) => {
  if (ev.isComposing) return;
  if ($confirm.open) return; // 確認の画面のキー操作（Esc で閉じる等）は dialog に任せる
  const inSearch = ev.target === $search;
  const card = cardOf(document.activeElement);

  if (ev.key === "Escape") {
    ev.preventDefault();
    if ($search.value) {
      $search.value = "";
      render();
      $search.focus();
    } else if (dupOnly) {
      dupOnly = false;
      disarmCloseDups();
      render();
    } else {
      leave(prevTabId);
    }
    return;
  }

  if (inSearch) {
    if (ev.key === "Enter") {
      const first = cards()[0];
      if (first) leave(Number(first.dataset.id));
    } else if (ev.key === "ArrowDown") {
      const first = cards()[0];
      if (first) {
        ev.preventDefault();
        first.focus();
      }
    }
    return;
  }

  if (ev.key === "/" ) {
    ev.preventDefault();
    $search.focus();
    return;
  }

  if (card) {
    if (ev.key.startsWith("Arrow")) {
      ev.preventDefault();
      moveFocus(card, ev.key);
      return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      leave(Number(card.dataset.id));
      return;
    }
    if (ev.key === "Delete") {
      ev.preventDefault();
      const list = cards();
      const i = list.indexOf(card);
      const neighbor = list[i + 1] || list[i - 1];
      if (neighbor) neighbor.focus();
      api.tabs.remove(Number(card.dataset.id));
      return;
    }
  }

  // 文字キーは検索欄へ回す
  if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    $search.focus();
  }
});

$search.addEventListener("input", render);

// ---- 変化の追従 ----
api.tabs.onCreated.addListener(scheduleRefresh);
api.tabs.onRemoved.addListener(scheduleRefresh);
api.tabs.onMoved.addListener(scheduleRefresh);
api.tabs.onAttached.addListener(scheduleRefresh);
api.tabs.onDetached.addListener(scheduleRefresh);
onTabUpdated(scheduleRefresh, ["title", "status", "url", "favIconUrl", "discarded", "hidden", "pinned"]);
api.permissions.onAdded.addListener(refreshPermission);
api.permissions.onRemoved.addListener(refreshPermission);

// 画像の更新を反映する。自分と同じ種類（通常／プライベート）のウィンドウの分だけ受け取る
function applyUpdate(msg) {
  if (!msg || !!msg.incognito !== !!(selfTab && selfTab.incognito)) return;
  if (msg.type === "thumb-updated") {
    const old = thumbUrls.get(msg.key);
    if (old && old.startsWith("blob:")) URL.revokeObjectURL(old);
    thumbUrls.delete(msg.key);
    scheduleRefresh();
  } else if (msg.type === "icon-updated" && Array.isArray(msg.keys)) {
    msg.keys.forEach((k) => iconData.delete(k));
    scheduleRefresh();
  }
}
api.runtime.onMessage.addListener((msg) => {
  applyUpdate(msg);
});

// ---- 起動 ----
(async () => {
  selfTab = await api.tabs.getCurrent();
  await Promise.all([loadSettings(), refreshPermission()]);
  await refresh();
  requestMissing();
  // 開いたときの位置
  const list = cards();
  if (!list.length) {
    $search.focus();
  } else if (settings.start === "top") {
    list[0].focus({ preventScroll: true });
    window.scrollTo(0, 0);
  } else if (settings.start === "bottom") {
    list[list.length - 1].focus({ preventScroll: true });
    window.scrollTo(0, document.documentElement.scrollHeight);
  } else {
    const active = $grid.querySelector(".card.active") || list[0];
    active.focus({ preventScroll: true });
    // 描画が落ち着いてから、カードが画面の中央に来る位置へページごとスクロールする
    // （以前の scrollIntoView では先頭から動かないことがあった。原因は未特定）
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const card = $grid.querySelector(`.card[data-id="${active.dataset.id}"]`) || active;
        const r = card.getBoundingClientRect();
        window.scrollTo(0, window.scrollY + r.top + r.height / 2 - window.innerHeight / 2);
      })
    );
  }
})().catch(console.error);
