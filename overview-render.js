"use strict";

// 描画: カードを作る・表示するカードを決める・並べる・上部の表示を更新する

// ======== カード ========
function faviconEl(tab, cls) {
  const src = iconFor(tab);
  if (!src) return null;
  const img = document.createElement("img");
  if (cls) img.className = cls;
  img.src = src;
  img.alt = "";
  return img;
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function button(className, text, title) {
  const b = el("button", className, text);
  b.type = "button";
  if (title) b.title = title;
  return b;
}

// 画像が無いときの表示: favicon（無ければ頭文字）とホスト名、撮るためのボタン
function placeholder(tab) {
  const ph = el("div", "ph");
  const letter = el("div", "ph-letter");
  const fav = faviconEl(tab);
  if (fav) letter.append(fav);
  else letter.textContent = (hostOf(tab.url).replace(/^www\./, "")[0] || "?").toUpperCase();
  ph.append(letter, el("div", "ph-host", hostOf(tab.url)));

  if (CAN_CAPTURE_BACKGROUND && tab.discarded && isCapturableUrl(tab.url)) {
    ph.append(button("load", t("loadCapture"), t("loadCaptureTitle")));
  } else if (!CAN_CAPTURE_BACKGROUND && isCapturableUrl(tab.url)) {
    // Chrome は見ていないタブを撮れないので、押されたときだけ一度表示して撮る
    ph.append(button("load show", t("showCapture"), t("showCaptureTitle")));
  }
  return ph;
}

// 左下のバッジの文言（無ければ null）
function badgeText(tab, hasThumb) {
  let badge = null;
  const failure = loadFailures.get(tab.id);
  if (failure && !hasThumb) badge = t("badgeFailed", failure);
  else if (tab.discarded) badge = t("badgeUnloaded");
  else if (!isCapturableUrl(tab.url)) badge = t("badgeNoPreview");
  else if (!hasThumb && !(CAN_CAPTURE_BACKGROUND && permAll)) badge = t("badgeNotCaptured");
  if (tab.pinned) badge = badge ? `📌 ${badge}` : "📌";
  return badge;
}

function buildCard(tab, isActive, dupCount, groupStart) {
  const card = el("div", "card" + (isActive ? " active" : "") + (groupStart ? " group-start" : ""));
  card.draggable = canDrag();
  card.tabIndex = -1;
  card.dataset.id = String(tab.id);
  card.setAttribute("role", "option");
  card.setAttribute("aria-selected", String(isActive));
  card.title = `${tab.title || ""}\n${tab.url || ""}`;

  const thumb = el("div", "thumb");
  const src = thumbUrls.get(TG_DB.keyFor(tab.url));
  if (src) {
    const img = el("img");
    img.src = src;
    img.alt = "";
    img.draggable = false;
    thumb.append(img);
  } else {
    thumb.append(placeholder(tab));
  }

  // 撮影中・撮影し終えた直後の表示（撮り直しても見た目が変わらないページでも、終わったことが分かるように）
  if (busyIds.has(tab.id)) thumb.append(el("div", "overlay", t("capturing")));
  else if (doneIds.has(tab.id)) thumb.append(el("div", "overlay done", t("captured")));

  const badge = badgeText(tab, !!src);
  if (badge) thumb.append(el("span", "badge", badge));
  if (dupCount > 1) {
    thumb.append(
      button("dup", t("duplicateBadge", dupCount), t(dupOnly ? "duplicateBadgeHide" : "duplicateBadgeShow"))
    );
  }
  // 画像があるカードには撮り直すボタン（休止中で古い画像が残っているときなど）
  if (src && isCapturableUrl(tab.url)) {
    const again = button(
      "recapture",
      "↻",
      t(CAN_CAPTURE_BACKGROUND ? "recaptureTitleBackground" : "recaptureTitleShow")
    );
    again.setAttribute("aria-label", t("recapture"));
    thumb.append(again);
  }
  const close = button("close", "×", t("closeTab"));
  close.setAttribute("aria-label", t("closeTab"));
  thumb.append(close);

  const meta = el("div", "meta");
  const fav = faviconEl(tab, "fav");
  if (fav) meta.append(fav);
  meta.append(el("span", "title", tab.title || tab.url || t("untitled")));

  card.append(thumb, meta, el("div", "url", tab.url || ""));
  return card;
}

// カードの中身を決める値の並び。これが前回と同じなら、カードを作り直さない
function cardSignature(tab, isActive, dupCount, groupStart) {
  return JSON.stringify([
    tab.title, tab.url, tab.discarded, tab.pinned,
    thumbUrls.get(TG_DB.keyFor(tab.url)) || "", iconFor(tab) || "",
    isActive, dupCount, groupStart, loadFailures.get(tab.id) || "", permAll, dupOnly, canDrag(),
    busyIds.has(tab.id), doneIds.has(tab.id),
  ]);
}

// ======== 表示するカードを決める（並び順・検索・重複の表示） ========
function computeView() {
  const terms = $search.value.toLowerCase().split(/\s+/).filter(Boolean);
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
  return { terms, groups, dupCount, shown, groupStarts };
}

// ======== カードを並べる ========
// 中身が変わったカードだけ作り直す。毎回全部作り直すと、画像が描き直されてちらつき、
// フォーカスを戻すたびに画面がそのカードまでスクロールしていた（一括撮影中に目立つ）
function renderCards({ shown, dupCount, groupStarts }) {
  const aid = activeId();
  const next = shown.map((t) => {
    const isActive = t.id === aid;
    const dc = dupCount.get(t.id) || 1;
    const gs = groupStarts.has(t.id);
    const sig = cardSignature(t, isActive, dc, gs);
    const cached = cardCache.get(t.id);
    if (cached && cached.sig === sig) return cached.el;
    const card = buildCard(t, isActive, dc, gs);
    cardCache.set(t.id, { sig, el: card });
    return card;
  });
  const liveIds = new Set(tabs.map((t) => t.id));
  for (const id of cardCache.keys()) if (!liveIds.has(id)) cardCache.delete(id);

  const current = [...$grid.children];
  const sameOrder =
    current.length === next.length && current.every((c, i) => c.dataset.id === next[i].dataset.id);
  if (sameOrder) {
    // 並びが同じなら、変わったカードだけ差し替える（スクロール位置はそのまま）
    current.forEach((c, i) => {
      if (c !== next[i]) c.replaceWith(next[i]);
    });
  } else {
    const y = window.scrollY;
    $grid.replaceChildren(...next);
    window.scrollTo(0, y);
  }
  $grid.classList.toggle("dup-mode", dupOnly);
}

// ======== 上部の表示（件数・重複・一括撮影のボタン） ========
function renderToolbar({ terms, groups, shown }) {
  $searchClear.hidden = !$search.value;

  const extra = groups.reduce((n, g) => n + g.length - 1, 0);
  $dups.hidden = extra === 0 && !dupOnly;
  $dups.setAttribute("aria-pressed", String(dupOnly));
  $dups.textContent = dupOnly ? t("duplicatesOn") : t("duplicates", extra);
  const closable = tabsToClose(groups).length;
  $closeDups.hidden = !dupOnly || closable === 0;
  if (!$closeDups.classList.contains("armed")) $closeDups.textContent = t("closeDuplicates", closable);

  $count.textContent =
    terms.length || dupOnly ? t("countFiltered", shown.length, tabs.length) : t("countAll", tabs.length);
  $empty.textContent = t(dupOnly ? "emptyDuplicates" : "emptySearch");
  $empty.hidden = shown.length > 0;

  renderProgress();
  const pending = batchTargets().length;
  $loadAll.hidden = pending === 0 || !!progress;
  $loadAll.textContent = t(CAN_CAPTURE_BACKGROUND ? "loadAllUnloaded" : "loadAllMissing", pending);
  layoutBar();
}

// ======== バーの配置: 幅に余裕があれば設定を検索窓の横に並べ、収まらない分は ⚙ の中へ ========
// 左の項目ほど最後まで横に残る。重複や撮影関係のボタンは、設定より優先してバーに残す
const BAR_ITEMS = ["set-size", "set-order", "set-cols", "set-start", "set-pos"].map((id) =>
  document.getElementById(id)
);
const $bar = document.querySelector(".bar");
const $inlineSettings = document.getElementById("inline-settings");
const $settingsBtn = document.getElementById("settings-btn");
const $confirmSetting = document.getElementById("confirm-setting");
let barLayoutKey = "";

// 先頭から n 個を横に、残りを ⚙ の中に置く
function placeBarItems(n) {
  BAR_ITEMS.forEach((item, i) => {
    if (i < n) $inlineSettings.append(item);
    else $settings.insertBefore(item, $confirmSetting);
  });
  // ⚙ の中が空なら ⚙ を隠す（Chrome は「一括撮影の前に確認を出す」が常に中にある）
  $settingsBtn.hidden = n === BAR_ITEMS.length && $confirmSetting.hidden;
}

const barFits = () => $bar.scrollWidth <= $bar.clientWidth + 1;

// バーの幅か、バーに出ているボタンが変わったときだけ置き直す。
// 描画のたびに置き直すと、操作中の選択欄が動いてフォーカスが外れるため
function layoutBar() {
  const shown = [...$bar.children]
    .filter((c) => c !== $inlineSettings && c !== $settings && !c.hidden)
    .map((c) => `${c.id}:${c.textContent.length}`)
    .join(",");
  const key = `${$bar.clientWidth}|${shown}`;
  if (key === barLayoutKey) return;

  $bar.classList.remove("wrap");
  let n = BAR_ITEMS.length;
  placeBarItems(n);
  while (n > 0 && !barFits()) placeBarItems(--n);
  // 設定を全部 ⚙ に入れても収まらないほど狭いときだけ、2段を許す
  $bar.classList.toggle("wrap", !barFits());
  barLayoutKey = `${$bar.clientWidth}|${shown}`;
}

new ResizeObserver(() => layoutBar()).observe($bar);

// 使われなくなった blob: URL を解放する
function releaseUnusedThumbs() {
  const live = new Set(tabs.map((t) => TG_DB.keyFor(t.url)));
  for (const [key, u] of thumbUrls) {
    if (!live.has(key)) {
      if (u.startsWith("blob:")) URL.revokeObjectURL(u);
      thumbUrls.delete(key);
    }
  }
}

function render() {
  const active = document.activeElement;
  const focusedId = active && active.dataset ? active.dataset.id : null;

  const view = computeView();
  renderCards(view);
  renderToolbar(view);

  // 差し替えでフォーカスが外れたときだけ戻す。スクロールはさせない
  if (focusedId && !(document.activeElement && document.activeElement.dataset.id === focusedId)) {
    const again = $grid.querySelector(`.card[data-id="${focusedId}"]`);
    if (again) again.focus({ preventScroll: true });
  }
  releaseUnusedThumbs();
}
