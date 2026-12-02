"use strict";

// 一括撮影と「表示して撮影」。どちらも利用者がボタンを押したときだけ動く。
//
//   Firefox: 休止タブを前面に出さずに読み込み（tabs.reload）、captureTab で撮って休止に戻す
//   Chrome:  見ていないタブを撮れないので、1枚ずつ前面に出して撮り、最後に一覧へ戻る。
//            前面に出すと「画面を乗っ取られた」ように見えるので、一括のときは先に確認を出す
//
// 一覧ページの中で行う。背景処理は Manifest V3 ではしばらくすると止まるため、長い処理を置かない。
// 一覧を閉じると途中で止まる（読み込み中だった1件は読み込まれたまま残る）

const LOAD_TIMEOUT = 20000; // 読み込みを待つ上限（ms）
const STABLE_MS = 1500; // 読み込み完了がこの時間続いたら撮る

const loadQueue = [];
let loading = false; // 一括撮影の実行中
let showing = false; // 「表示して撮影」の実行中
let loadTotal = 0;
let loadDone = 0;

// 一括撮影の対象。Firefox は休止タブのうち画像の無いもの。
// Chrome は見ていないタブを撮れないので、休止に関係なく画像の無いタブすべて
function batchTargets() {
  return tabs.filter(
    (t) =>
      (CAN_CAPTURE_BACKGROUND ? t.discarded : true) &&
      isCapturableUrl(t.url) &&
      !thumbUrls.has(TG_DB.keyFor(t.url))
  );
}

// 全サイトへのアクセス許可を確かめ、無ければ求める。
// permissions.request はクリックの中で同期的に呼ぶ必要があるので、呼び出し側は await を挟まずにこれを呼ぶ
function ensurePermission() {
  return permAll ? Promise.resolve(true) : api.permissions.request({ origins: ["<all_urls>"] });
}

// 撮影を始めるとき: カードに「撮影中…」を重ねる
function markBusy(tabId) {
  busyIds.add(tabId);
  clearTimeout(doneIds.get(tabId));
  doneIds.delete(tabId);
  render();
}

// 撮影を終えたとき: 結果を記録し、撮れたならカードに「✓ 撮影しました」を少しの間重ねる。
// 同じページだと撮り直しても見た目がほとんど変わらず、終わったことが分からないため
function recordResult(tabId, result) {
  busyIds.delete(tabId);
  if (isOk(result)) {
    loadFailures.delete(tabId);
    doneIds.set(
      tabId,
      setTimeout(() => {
        doneIds.delete(tabId);
        render();
      }, 2000)
    );
  } else {
    loadFailures.set(tabId, resultText(result));
  }
  render();
}

// ======== 一括撮影 ========
function loadAndCapture(ids) {
  if (!ids.length || showing) return;
  ensurePermission().then(async (ok) => {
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
    markBusy(id);
    let result;
    try {
      result = CAN_CAPTURE_BACKGROUND ? await loadOne(id) : await showOne(id, rediscard);
    } catch (e) {
      result = makeResult("error", e && e.message);
    }
    // 撮影中に利用者が別のタブを開いたら、取り合わないように残りをやめる
    if (result.code === "switched" || result.code === "switched-before") {
      loadTotal -= loadQueue.length;
      loadQueue.length = 0;
    }
    recordResult(id, result);
    await logResult(id, result);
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

// 記録だけ。console.warn にすると Chrome の chrome://extensions の「エラー」に並ぶので使わない
// （失敗の理由はカードにも出る）。開発者向けなので英語
async function logResult(id, result) {
  const tab = await api.tabs.get(id).catch(() => null);
  const where = tab ? (tab.incognito ? "(private)" : tab.url) : `(tab ${id})`;
  const what = result.detail != null ? `${result.code}: ${result.detail}` : result.code;
  if (isOk(result)) console.debug("[tabgrid] captured:", what, where);
  else console.log("[tabgrid] not captured:", what, where);
}

// Firefox: 前面に出さずに読み込んで撮り、休止中だったなら休止に戻す。撮影の結果を返す
async function loadOne(tabId) {
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return makeResult("closed");
  if (!isCapturableUrl(tab.url)) return makeResult("bad-url");
  const wasDiscarded = tab.discarded;

  if (wasDiscarded) {
    try {
      await api.tabs.reload(tabId);
    } catch (e) {
      await api.tabs.update(tabId, { url: tab.url });
    }
    // reload がエラーにならずに何もしなかった場合（休止のまま）も、URL を開き直す
    const t = await TG_CAP.waitTab(tabId, 3000, (x) => !x.discarded);
    if (t && t.discarded) await api.tabs.update(tabId, { url: tab.url }).catch(() => {});
  }
  const t = await TG_CAP.waitStable(tabId, LOAD_TIMEOUT, STABLE_MS);
  if (!t) return makeResult("closed");
  if (t.discarded) return makeResult("not-loaded");

  // 待ちきれなかったページ（重い・読み込みが続く）も、その時点の状態で撮る
  const { result, msg } = await TG_CAP.captureAndSave(t, { allowBackground: true });
  if (msg) applyUpdate(msg); // 自分の送った通知は自分に届かないので直接反映
  const iconMsg = await TG_CAP.cacheIcon(t).catch(() => null);
  if (iconMsg) applyUpdate(iconMsg);

  // 元の休止状態に戻す。途中で利用者が開いたタブはそのまま
  if (wasDiscarded) {
    const now = await api.tabs.get(tabId).catch(() => null);
    if (now && !now.active && !now.discarded) await api.tabs.discard(tabId).catch(() => {});
  }
  return result;
}

// ======== 表示して撮影（Chrome のみ） ========
// 一覧ページから撮るには全サイトへのアクセス許可が要る（activeTab は拡張のボタン・ショートカットでしか付かない）
function showAndCapture(tabId) {
  if (CAN_CAPTURE_BACKGROUND || showing || loading) return;
  ensurePermission().then(async (ok) => {
    if (!ok || showing || loading) return;
    await refreshPermission();
    showing = true;
    markBusy(tabId);
    const rediscard = [];
    let result;
    try {
      result = await showOne(tabId, rediscard);
    } catch (e) {
      result = makeResult("error", e && e.message);
    } finally {
      await finishShowing(rediscard);
      showing = false;
    }
    recordResult(tabId, result);
    scheduleRefresh();
  });
}

// 1枚を前面に出して撮る。休止中だったタブは rediscard に入れる（戻すのは finishShowing）。撮影の結果を返す
async function showOne(tabId, rediscard) {
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return makeResult("closed");
  if (!isCapturableUrl(tab.url)) return makeResult("bad-url");
  const wasDiscarded = tab.discarded;
  if (wasDiscarded) rediscard.push(tabId);
  await api.tabs.update(tabId, { active: true });

  // 読み込み済みのタブは描画を待つだけでよい。休止中だったタブは読み込みが落ち着くまで待つ
  const t =
    !wasDiscarded && tab.status === "complete"
      ? await sleep(400).then(() => api.tabs.get(tabId).catch(() => null))
      : await TG_CAP.waitStable(tabId, LOAD_TIMEOUT, STABLE_MS);
  if (!t) return makeResult("closed");
  if (!t.active) return makeResult("switched-before");
  await sleep(300); // 描画が落ち着くのを待つ

  const { result, msg } = await TG_CAP.captureAndSave(t, { requireActive: true });
  if (msg) applyUpdate(msg); // 自分の送った通知は自分に届かないので直接反映
  return result;
}

// 一覧へ戻してから、休止中だったタブを休止に戻す（表示中のタブは休止できない）
async function finishShowing(rediscard) {
  await api.tabs.update(selfTab.id, { active: true }).catch(() => {});
  for (const id of rediscard) {
    const t = await api.tabs.get(id).catch(() => null);
    if (t && !t.active && !t.discarded) await api.tabs.discard(id).catch(() => {});
  }
}

// ======== 一括撮影のボタンと確認の画面 ========
// 「撮影を始める」のクリックの中で loadAndCapture を呼ぶ（許可の要求はクリックの中でしか出せないため）
const $confirm = document.getElementById("confirm");
const $confirmSkip = document.getElementById("confirm-skip");

$loadAll.addEventListener("click", () => {
  const targets = batchTargets();
  if (CAN_CAPTURE_BACKGROUND || settings.skipShowConfirm) {
    loadAndCapture(targets.map((t) => t.id));
    return;
  }
  const slow = targets.filter((t) => t.discarded).length;
  const sec = Math.ceil((targets.length - slow) * 1.2 + slow * 4); // 読み込み済み 約1秒、休止中 数秒
  const time = sec < 60 ? t("timeSeconds", sec) : t("timeMinutes", Math.round(sec / 60));
  document.getElementById("confirm-body").textContent = t("confirmBody", targets.length);
  document.getElementById("confirm-time").textContent = t("confirmTime", time);
  $confirmSkip.checked = false;
  $confirm.showModal();
});

document.getElementById("confirm-cancel").addEventListener("click", () => $confirm.close());
document.getElementById("confirm-ok").addEventListener("click", () => {
  $confirm.close();
  if ($confirmSkip.checked) {
    settings.skipShowConfirm = true;
    $showConfirm.checked = false; // 設定欄の「一括撮影の前に確認を出す」にも反映
    api.storage.local.set({ skipShowConfirm: true });
  }
  loadAndCapture(batchTargets().map((t) => t.id));
});

// ======== 進み具合 ========
// 即座に出す（タブ一覧の再描画を待たない）
function renderProgress() {
  $progress.hidden = !progress;
  if (!progress) return;
  $progbar.max = Math.max(1, progress.total);
  $progbar.value = progress.done;
  $progtext.textContent = t("progress", progress.done, progress.total);
}

function setProgress(p) {
  progress = p && p.total > 0 && p.done < p.total ? { done: p.done, total: p.total } : null;
  renderProgress();
  $loadAll.hidden = !!progress || batchTargets().length === 0;
}

$cancel.addEventListener("click", () => {
  // 待ちの分を捨てる。読み込み中の1件は最後まで進めて休止に戻す
  $cancel.disabled = true;
  loadTotal -= loadQueue.length;
  loadQueue.length = 0;
  $progtext.textContent = t("progressStopping");
});
