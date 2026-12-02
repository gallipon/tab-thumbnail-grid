"use strict";

// 操作（クリック・ドラッグ・キー）と、タブの変化への追従、起動。一覧ページの最後に読み込む

// ======== クリック ========
$grid.addEventListener("click", (ev) => {
  const card = cardOf(ev.target);
  if (!card) return;
  const id = Number(card.dataset.id);

  if (ev.target.closest(".close")) {
    ev.stopPropagation();
    api.tabs.remove(id);
  } else if (ev.target.closest(".dup")) {
    // 重複の表示へ切り替え（表示中なら解除）、押したタブのところへ移る
    ev.stopPropagation();
    toggleDupOnly();
    const again = $grid.querySelector(`.card[data-id="${id}"]`);
    if (again) {
      again.focus();
      again.scrollIntoView({ block: "center" });
    }
  } else if (ev.target.closest(".recapture")) {
    ev.stopPropagation();
    if (CAN_CAPTURE_BACKGROUND) loadAndCapture([id]);
    else showAndCapture(id);
  } else if (ev.target.closest(".show")) {
    ev.stopPropagation();
    showAndCapture(id);
  } else if (ev.target.closest(".load")) {
    ev.stopPropagation();
    loadAndCapture([id]);
  } else {
    leave(id);
  }
});

// 中クリックで閉じる
$grid.addEventListener("auxclick", (ev) => {
  const card = cardOf(ev.target);
  if (card && ev.button === 1) {
    ev.preventDefault();
    api.tabs.remove(Number(card.dataset.id));
  }
});

// ======== ドラッグで並べ替え ========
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

// ======== キー操作 ========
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

// Esc: 検索欄を空にする → 重複の表示を解除する → 一覧を閉じる、の順
function onEscape() {
  if ($search.value) {
    $search.value = "";
    render();
    $search.focus();
  } else if (dupOnly) {
    toggleDupOnly();
  } else {
    leave(prevTabId);
  }
}

function onSearchKey(ev) {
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
}

// カードにフォーカスがあるときのキー。処理したら true
function onCardKey(ev, card) {
  if (ev.key.startsWith("Arrow")) {
    moveFocus(card, ev.key);
  } else if (ev.key === "Enter" || ev.key === " ") {
    leave(Number(card.dataset.id));
  } else if (ev.key === "Delete") {
    const list = cards();
    const i = list.indexOf(card);
    const neighbor = list[i + 1] || list[i - 1];
    if (neighbor) neighbor.focus();
    api.tabs.remove(Number(card.dataset.id));
  } else {
    return false;
  }
  ev.preventDefault();
  return true;
}

document.addEventListener("keydown", (ev) => {
  if (ev.isComposing) return;
  // 確認の画面・設定欄が開いているときのキー操作（Esc で閉じる等）は、それぞれに任せる
  if ($confirm.open || $settings.matches(":popover-open")) return;

  if (ev.key === "Escape") {
    ev.preventDefault();
    onEscape();
    return;
  }
  if (ev.target === $search) {
    onSearchKey(ev);
    return;
  }
  if (ev.key === "/") {
    ev.preventDefault();
    $search.focus();
    return;
  }
  const card = cardOf(document.activeElement);
  if (card && onCardKey(ev, card)) return;

  // 文字キーは検索欄へ回す
  if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) $search.focus();
});

$search.addEventListener("input", render);

// 検索欄の右端の ×。検索を空にして、続けて打てるように検索欄にカーソルを残す
$searchClear.addEventListener("click", () => {
  $search.value = "";
  render();
  $search.focus();
});

// ======== 変化の追従 ========
api.tabs.onCreated.addListener(scheduleRefresh);
api.tabs.onRemoved.addListener(scheduleRefresh);
api.tabs.onMoved.addListener(scheduleRefresh);
api.tabs.onAttached.addListener(scheduleRefresh);
api.tabs.onDetached.addListener(scheduleRefresh);
onTabUpdated(scheduleRefresh, ["title", "status", "url", "favIconUrl", "discarded", "hidden", "pinned"]);
api.permissions.onAdded.addListener(refreshPermission);
api.permissions.onRemoved.addListener(refreshPermission);
api.runtime.onMessage.addListener((msg) => {
  applyUpdate(msg);
});

// ======== 起動 ========

// 開いたときの位置（設定の「開いたとき」）
function placeInitialFocus() {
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
    // （描画の直後に scrollIntoView すると先頭から動かないことがあった）
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const card = $grid.querySelector(`.card[data-id="${active.dataset.id}"]`) || active;
        const r = card.getBoundingClientRect();
        window.scrollTo(0, window.scrollY + r.top + r.height / 2 - window.innerHeight / 2);
      })
    );
  }
}

(async () => {
  selfTab = await api.tabs.getCurrent();
  await Promise.all([loadSettings(), refreshPermission()]);
  await refresh();
  requestMissing();
  placeInitialFocus();
})().catch(console.error);
