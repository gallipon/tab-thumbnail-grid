// AMO に出す Firefox 用の zip（dist/firefox.zip）を作る。Firefox で使うファイルだけを入れる。
// Windows PowerShell 5.1 の Compress-Archive は zip 内のパスの区切りを "\" にし、AMO に受け付けられないため、
// 外部ライブラリを使わずにここで組み立てる（区切りは "/"、ファイル名は UTF-8）。
// 使い方: node tools/build-firefox.mjs
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { root, SHARED_FILES, FIREFOX_ONLY_FILES, crc32 } from "./lib.mjs";

const outFile = path.join(root, "dist", "firefox.zip");
const FILES = ["manifest.json", ...SHARED_FILES, ...FIREFOX_ONLY_FILES];

// 参照されているファイルが入っているかを確かめる（入れ忘れると AMO で落ちる、または一覧が開かない）
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const html = fs.readFileSync(path.join(root, "overview.html"), "utf8");
const referenced = [
  ...manifest.background.scripts,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...[...html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+)"/g)].map((m) => m[1]),
];
const missing = referenced.filter((f) => !FILES.includes(f));
if (missing.length) {
  console.error("参照されているのに FILES（tools/lib.mjs）に無い:", missing.join(", "));
  process.exit(1);
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

const locals = [];
const centrals = [];
let offset = 0;

for (const name of FILES) {
  const src = path.join(root, name);
  const data = fs.readFileSync(src);
  const packed = zlib.deflateRawSync(data, { level: 9 });
  const crc = crc32(data);
  const { time, date } = dosDateTime(fs.statSync(src).mtime);
  const nameBuf = Buffer.from(name, "utf8");

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // 展開に必要な版
  local.writeUInt16LE(0x0800, 6); // ファイル名は UTF-8
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  locals.push(local, nameBuf, packed);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4); // 作成した版
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(offset, 42);
  centrals.push(central, nameBuf);

  offset += local.length + nameBuf.length + packed.length;
}

const centralBuf = Buffer.concat(centrals);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(FILES.length, 8);
end.writeUInt16LE(FILES.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, Buffer.concat([...locals, centralBuf, end]));
console.log(`built ${path.relative(root, outFile)} (${FILES.length} files, version ${manifest.version})`);
