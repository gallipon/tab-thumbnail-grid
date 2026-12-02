// icons/icon-{16,32,48,128}.png を作る（Chrome は SVG のアイコンを使えないため）。
// 図柄は icons/grid.svg と同じ「角丸の正方形4つ」。外部ライブラリを使わず、4x4 の超標本化で縁を滑らかにする。
// 使い方: node tools/make-icons.mjs
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const COLOR = [0x8f, 0x8f, 0x9d]; // grid.svg と同じ。明るい・暗いツールバーのどちらでも見える灰色
const RECTS = [[1, 1], [9, 1], [1, 9], [9, 9]]; // 16x16 の座標で、各正方形の左上
const SIDE = 6;
const RADIUS = 1.2;

function inside(x, y) {
  for (const [rx, ry] of RECTS) {
    if (x < rx || x > rx + SIDE || y < ry || y > ry + SIDE) continue;
    const cx = Math.min(Math.max(x, rx + RADIUS), rx + SIDE - RADIUS);
    const cy = Math.min(Math.max(y, ry + RADIUS), ry + SIDE - RADIUS);
    if ((x - cx) ** 2 + (y - cy) ** 2 <= RADIUS ** 2) return true;
  }
  return false;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size) {
  const SS = 4;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0; // フィルタなし
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = ((x + (sx + 0.5) / SS) * 16) / size;
          const v = ((y + (sy + 0.5) / SS) * 16) / size;
          if (inside(u, v)) hit++;
        }
      }
      const o = row + 1 + x * 4;
      raw[o] = COLOR[0];
      raw[o + 1] = COLOR[1];
      raw[o + 2] = COLOR[2];
      raw[o + 3] = Math.round((hit / (SS * SS)) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // ビット深度
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [16, 32, 48, 128]) {
  const file = path.join(root, "icons", `icon-${size}.png`);
  fs.writeFileSync(file, png(size));
  console.log("wrote", path.relative(root, file));
}
