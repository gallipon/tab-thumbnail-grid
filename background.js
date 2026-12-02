"use strict";

// 背景処理: 撮影のきっかけを拾って撮る・一覧タブを開閉する・キャッシュを整理する。
//
// Chrome では service worker として単独で読み込まれるので、共通部分をここで読む。
// Firefox では manifest の background.scripts で先に読み込まれている（importScripts は無い）
if (typeof importScripts === "function" && typeof TG_DB === "undefined") {
  importScripts("compat.js", "db.js", "capture.js");
}

// Manifest V3 の背景処理は、しばらく使わないと止まり、メモリの中身が消える。
// - リスナーはすべて最上位で同期的に登録する（止まった後の起動でイベントを受けるため）
// - 消えて困る状態は持たない。プライベートの画像は storage.session（TG_PRIV）、
//   休止タブの一括撮影は一覧ページ側（overview-batch.js）で行う
// - 下の撮影キューや間引きのタイマーは数秒で終わるので、消えても実害は無い

const OVERVIEW_URL = api.runtime.getURL("overview.html");
const MAX_THUMBS = 400; // サムネイルのキャッシュ上限
const MAX_ICONS = 1000; // favicon のキャッシュ上限（キーは1つの favicon につき最大2件）
const REVISIT_MS = 5000; // Chrome: 表示中のタブを撮り直す間隔

function isOverview(tab) {
  return typeof tab.url === "string" && tab.url.startsWith(OVERVIEW_URL);
}

// 撮影してよいタブか。
// - discarded（休止中）は撮らない。中身が無く、読み込ませると「勝手な再読み込み」になる
//   （読み込むのは、一覧で利用者が押したときだけ）
// - 読み込み中は撮らない（途中の画面が残る）
function isCapturable(tab) {
  if (!tab || tab.discarded || tab.status !== "complete") return false;
  return isCapturableUrl(tab.url);
}

function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms)]);
}

// ======== 撮影キュー（同時に1件ずつ、タブごとに間引く） ========

const timers = new Map(); // タブ ID -> 間引き中のタイマー
const queued = new Set(); // キューに入っているタブ ID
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
    .catch((e) => makeResult("error", e && e.message))
    .finally(() => queued.delete(tabId));
  return chain;
}

// 撮影の結果を返す（compat.js の makeResult）
async function captureNow(tabId) {
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return makeResult("closed");
  if (!isCapturable(tab)) {
    if (tab.discarded) return makeResult("discarded");
    if (tab.status !== "complete") return makeResult("loading");
    return makeResult("bad-url");
  }
  const { result } = await TG_CAP.captureAndSave(tab, {
    allowBackground: await hasAllUrls(),
    // Chrome は表示中のタブを数秒おきに撮り直すので、前回と同じ画像なら書かない
    shouldSave: CAN_CAPTURE_BACKGROUND ? null : (dataUrl) => changedSince(tab, dataUrl),
  });
  return result;
}

// ---- 変化の無い画像を書かない（Chrome のみ） ----
const lastShot = new Map(); // タブ ID -> 前回保存した画像の目印

function changedSince(tab, dataUrl) {
  const sig = `${tab.url}|${quickHash(dataUrl)}`;
  if (lastShot.get(tab.id) === sig) return false;
  lastShot.set(tab.id, sig);
  return true;
}

function quickHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 7) h = Math.imul(h ^ s.charCodeAt(i), 16777619); // 全文字は見なくてよい
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

// ======== 見ている間の撮り直し（Chrome のみ） ========
// Chrome は見ていないタブを撮れず、タブを切り替えた後では離れたタブも撮れない。
// そこで表示中のタブを数秒おきに撮り直し、離れる直前に近い画面をキャッシュに残す。
// Chrome のウィンドウにフォーカスが無いあいだは止める（フォーカスが戻ると再開する）。
// Firefox は離れるタブを captureTab で撮れるので使わない
let revisitTimer = null;

function startRevisit() {
  if (CAN_CAPTURE_BACKGROUND || revisitTimer) return;
  revisitTimer = setTimeout(revisitTick, REVISIT_MS);
}

async function revisitTick() {
  revisitTimer = null;
  if (!(await hasAllUrls())) return; // 許可が無い（タブ切り替えでは撮れない）なら止める
  const win = await api.windows.getLastFocused().catch(() => null);
  if (!win || !win.focused) return; // 他のアプリを使っている間は止める
  const [tab] = await api.tabs.query({ active: true, windowId: win.id });
  if (tab && isCapturable(tab)) enqueue(tab.id);
  startRevisit();
}

// ======== favicon（Firefox のみ。Chrome は一覧ページが _favicon/ で直接読む） ========
const iconTimers = new Map();

function scheduleIcon(tabId, delay) {
  if (HAS_FAVICON_API) return;
  clearTimeout(iconTimers.get(tabId));
  iconTimers.set(
    tabId,
    setTimeout(async () => {
      iconTimers.delete(tabId);
      const tab = await api.tabs.get(tabId).catch(() => null);
      TG_CAP.cacheIcon(tab).catch((e) => console.debug("icon skipped", tabId, e && e.message));
    }, delay)
  );
}

// ======== 撮影のきっかけ ========
onTabUpdated(
  async (tabId, info, tab) => {
    if (info.status === "complete") {
      if (tab.active) {
        schedule(tabId, 600);
        startRevisit();
      } else if (CAN_CAPTURE_BACKGROUND && (await hasAllUrls())) {
        schedule(tabId, 1500);
      }
      scheduleIcon(tabId, 1000);
    }
    if (info.favIconUrl) scheduleIcon(tabId, 1000);
  },
  ["status", "favIconUrl"]
);

api.tabs.onActivated.addListener(async ({ tabId, previousTabId }) => {
  // 切り替えた先のタブを撮り直す。activeTab だけの状態では権限が無く失敗するが、無害
  schedule(tabId, 700);
  startRevisit();
  // 離れたタブを撮る（Firefox のみ。Chrome は previousTabId も見ていないタブの撮影も無い）。
  // 直前まで見ていた状態が残るので、後で休止させられても新しい画像が出る
  if (previousTabId != null && CAN_CAPTURE_BACKGROUND && (await hasAllUrls())) {
    clearTimeout(timers.get(previousTabId));
    timers.delete(previousTabId);
    enqueue(previousTabId);
  }
});

api.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(timers.get(tabId));
  timers.delete(tabId);
  clearTimeout(iconTimers.get(tabId));
  iconTimers.delete(tabId);
  lastShot.delete(tabId);
});

// Chrome のウィンドウにフォーカスが戻ったら、見ている間の撮り直しを再開する
api.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== api.windows.WINDOW_ID_NONE) startRevisit();
});

// ======== 後片付け ========

// 最後のプライベートウィンドウが閉じたら、プライベートの画像を消す
api.windows.onRemoved.addListener(async () => {
  const wins = await api.windows.getAll();
  if (!wins.some((w) => w.incognito)) await TG_PRIV.clear().catch(() => {});
});

// キャッシュの整理は起動時とインストール時だけ（背景処理が起きるたびにはしない）
function pruneAll() {
  TG_DB.prune("thumbs", MAX_THUMBS).catch((e) => console.warn("prune thumbs failed", e));
  TG_DB.prune("icons", MAX_ICONS).catch((e) => console.warn("prune icons failed", e));
}
api.runtime.onStartup.addListener(pruneAll);
api.runtime.onInstalled.addListener(pruneAll);
api.runtime.onStartup.addListener(startRevisit);
api.permissions.onAdded.addListener(startRevisit);

// ======== 一覧の開閉 ========
async function closeOverview(overviewTab) {
  const prev = Number(new URL(overviewTab.url).searchParams.get("prev"));
  if (prev) await api.tabs.update(prev, { active: true }).catch(() => {});
  await api.tabs.remove(overviewTab.id);
}

async function toggle() {
  const [active] = await api.tabs.query({ active: true, currentWindow: true });
  if (!active) return;
  if (isOverview(active)) return closeOverview(active);

  // 今見ているタブを先に撮る（ここでは activeTab が有効）
  if (isCapturable(active)) await withTimeout(enqueue(active.id), 1500);

  // 同じウィンドウに古い一覧タブが残っていれば閉じてから作り直す
  const inWindow = await api.tabs.query({ windowId: active.windowId });
  const stale = inWindow.filter(isOverview).map((t) => t.id);
  if (stale.length) await api.tabs.remove(stale).catch(() => {});

  // 一覧タブの位置（一覧の設定「一覧の位置」）: 今のタブの隣か、末尾。
  // 末尾は index を省かずに明示する（openerTabId があると、省いたとき開いたタブの近くに入るブラウザがあるため）
  const { overviewPos } = await api.storage.local.get({ overviewPos: "next" });
  // 古い一覧タブが左にあった場合、閉じたことで今のタブの位置が変わるので取り直す
  const current = stale.length ? await api.tabs.get(active.id).catch(() => active) : active;
  const index = overviewPos === "end" ? inWindow.length - stale.length : current.index + 1;

  await api.tabs.create({
    url: `${OVERVIEW_URL}?prev=${active.id}`,
    windowId: active.windowId,
    index,
    openerTabId: active.id,
  });
}

api.commands.onCommand.addListener((command) => {
  if (command === "toggle-overview") toggle().catch((e) => console.error(e));
});
api.action.onClicked.addListener(() => toggle().catch((e) => console.error(e)));

// ======== 一覧ページからの依頼（返事は要らない） ========
api.runtime.onMessage.addListener((msg) => {
  if (!msg || !Array.isArray(msg.tabIds)) return;
  if (msg.type === MSG.CAPTURE_MISSING) msg.tabIds.forEach((id) => enqueue(id));
  else if (msg.type === MSG.CACHE_ICONS) msg.tabIds.forEach((id) => scheduleIcon(id, 0));
});
