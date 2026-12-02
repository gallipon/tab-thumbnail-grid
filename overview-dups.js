"use strict";

// 重複したタブ: 同じ URL（# 以下を除く）のタブをまとめる・重複だけを表示する・まとめて閉じる

// 2つ以上あるものだけを、渡した並び順で返す
function duplicateGroups(list = tabs) {
  const byKey = new Map();
  for (const t of list) {
    const k = TG_DB.keyFor(t.url);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(t);
  }
  return [...byKey.values()].filter((g) => g.length > 1);
}

// グループの中で残すタブ: 元のアクティブタブ → ピン留め → 休止していないもの → 最近見たもの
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

// 閉じるタブ。各グループで1つ残し、ピン留めしたタブは閉じない
function tabsToClose(groups) {
  return groups.flatMap((g) => {
    const keep = keeperOf(g);
    return g.filter((t) => t !== keep && !t.pinned).map((t) => t.id);
  });
}

function toggleDupOnly() {
  dupOnly = !dupOnly;
  disarmCloseDups();
  render();
}

$dups.addEventListener("click", toggleDupOnly);

// 「重複を閉じる」は2回押しで実行（1回目で件数を見せる）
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
    $closeDups.textContent = t("closeDuplicatesConfirm", ids.length);
    armTimer = setTimeout(() => {
      disarmCloseDups();
      render();
    }, 4000);
    return;
  }
  disarmCloseDups();
  api.tabs.remove(ids);
});
