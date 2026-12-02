// tools/ のスクリプトで共通に使うもの
import path from "node:path";

export const root = path.resolve(import.meta.dirname, "..");

// 拡張に含めるファイル。ファイルを足したら、ここだけ直す
export const SHARED_FILES = [
  "compat.js",
  "db.js",
  "capture.js",
  "background.js",
  "overview.html",
  "overview.css",
  "overview-core.js",
  "overview-dups.js",
  "overview-render.js",
  "overview-batch.js",
  "overview-input.js",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
  "_locales/en/messages.json",
  "_locales/ja/messages.json",
];
export const FIREFOX_ONLY_FILES = ["icon-reader.js"]; // favicon をページのキャッシュから読む（Chrome は _favicon/ を使う）

// CRC-32（zip と PNG で使う）
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
