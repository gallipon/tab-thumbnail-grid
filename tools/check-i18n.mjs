// 言語ファイル（_locales/*/messages.json）を点検する。
//   1. コード・HTML・manifest で使っている名前が、すべての言語ファイルにあるか
//   2. 言語ファイル同士で、名前の一覧が一致しているか
//   3. どこからも使われていない名前が無いか
// 使い方: node tools/check-i18n.mjs（問題があれば終了コード 1）
import fs from "node:fs";
import path from "node:path";
import { root, SHARED_FILES, FIREFOX_ONLY_FILES } from "./lib.mjs";

const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const locales = fs.readdirSync(path.join(root, "_locales"));
const messages = Object.fromEntries(
  locales.map((l) => [l, JSON.parse(read(`_locales/${l}/messages.json`))])
);

// 使っている名前を集める
const used = new Set();
const sources = [...SHARED_FILES, ...FIREFOX_ONLY_FILES].filter((f) => /\.(js|html)$/.test(f));
for (const f of sources) {
  const src = read(f);
  // t("名前" …) と t(条件 ? "名前" : "名前")
  for (const m of src.matchAll(/\bt\(\s*"(\w+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/\bt\([^()]*\?\s*"(\w+)"\s*:\s*"(\w+)"/g)) used.add(m[1]).add(m[2]);
  // data-i18n="名前" / data-i18n-title="名前" など
  for (const m of src.matchAll(/data-i18n(?:-[\w-]+)?="(\w+)"/g)) used.add(m[1]);
  // 撮影の結果: makeResult("記号") → result_記号（resultText が組み立てる）。
  // ok / ok-partial は撮れた場合で、理由を画面に出さないので訳文は要らない
  const addResult = (code) => {
    if (!code.startsWith("ok")) used.add(`result_${code.replace(/-/g, "_")}`);
  };
  for (const m of src.matchAll(/makeResult\(\s*"([\w-]+)"/g)) addResult(m[1]);
  for (const m of src.matchAll(/makeResult\([^()]*\?\s*"([\w-]+)"\s*:\s*"([\w-]+)"/g)) {
    addResult(m[1]);
    addResult(m[2]);
  }
}
for (const m of read("manifest.json").matchAll(/__MSG_(\w+)__/g)) used.add(m[1]);

let problems = 0;
const report = (msg) => {
  problems++;
  console.log(msg);
};

for (const l of locales) {
  for (const k of used) if (!messages[l][k]) report(`[${l}] 無い: ${k}`);
}
const base = locales[0];
for (const l of locales.slice(1)) {
  for (const k of Object.keys(messages[base])) if (!messages[l][k]) report(`[${l}] ${base} にあって無い: ${k}`);
  for (const k of Object.keys(messages[l])) if (!messages[base][k]) report(`[${base}] ${l} にあって無い: ${k}`);
}
for (const k of Object.keys(messages[base])) if (!used.has(k)) report(`使われていない: ${k}`);

console.log(
  problems ? `問題 ${problems} 件` : `OK（${locales.join(", ")}・使っている名前 ${used.size} 件）`
);
process.exitCode = problems ? 1 : 0;
