// icons/icon-{16,32,48,128}.png を作る（Chrome は SVG のアイコンを使えないため PNG にする）。
// 外部ライブラリを使わず、図形を 16x16 の座標で書き、4x4 の超標本化で縁を滑らかにして塗る。
//
// 図柄: 角を丸めた青いタイルの上に、白いカードを 2×2（タブの一覧）。左上のカードだけはっきりした白（今のタブ）。
// 色の付いたタイルにしたのは、明るい・暗いどちらのツールバーでも見えるようにするため。
//
// 使い方: node tools/make-icons.mjs [出力先のフォルダ]（省略すると icons/）
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { root, crc32 } from "./lib.mjs";

// ---- 図柄（16x16 の座標） ----
// 上から順に重ねて塗る。color は [R, G, B, 不透明度 0〜1]。gradient があれば上端→下端の色
const SHAPES = [
  // タイル
  { x: 0.5, y: 0.5, w: 15, h: 15, r: 3.5, gradient: [[0x3b, 0x82, 0xf6, 1], [0x25, 0x4e, 0xd8, 1]] },
  // カード 2×2（左上が今のタブ）
  { x: 3, y: 3, w: 4.4, h: 4.4, r: 1, color: [0xff, 0xff, 0xff, 1] },
  { x: 8.6, y: 3, w: 4.4, h: 4.4, r: 1, color: [0xff, 0xff, 0xff, 0.55] },
  { x: 3, y: 8.6, w: 4.4, h: 4.4, r: 1, color: [0xff, 0xff, 0xff, 0.55] },
  { x: 8.6, y: 8.6, w: 4.4, h: 4.4, r: 1, color: [0xff, 0xff, 0xff, 0.55] },
];

// 点 (x, y) が角丸の四角の中にあるか
function insideRoundRect(x, y, { x: rx, y: ry, w, h, r }) {
  if (x < rx || x > rx + w || y < ry || y > ry + h) return false;
  const cx = Math.min(Math.max(x, rx + r), rx + w - r);
  const cy = Math.min(Math.max(y, ry + r), ry + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;
}

function shapeColor(s, y) {
  if (!s.gradient) return s.color;
  const t = Math.min(1, Math.max(0, (y - s.y) / s.h));
  const [a, b] = s.gradient;
  return a.map((v, i) => v + (b[i] - v) * t);
}

// 1点の色（前掛けの重ね塗り）。戻り値は [R, G, B, A]（0〜255 と 0〜1）
function sample(x, y) {
  let [r, g, b, a] = [0, 0, 0, 0];
  for (const s of SHAPES) {
    if (!insideRoundRect(x, y, s)) continue;
    const [sr, sg, sb, sa] = shapeColor(s, y);
    const na = sa + a * (1 - sa);
    if (na === 0) continue;
    r = (sr * sa + r * a * (1 - sa)) / na;
    g = (sg * sa + g * a * (1 - sa)) / na;
    b = (sb * sa + b * a * (1 - sa)) / na;
    a = na;
  }
  return [r, g, b, a];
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
      // 超標本化: 色は不透明度で重み付けして平均する（縁が黒ずまないように）
      let [r, g, b, a] = [0, 0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = ((x + (sx + 0.5) / SS) * 16) / size;
          const v = ((y + (sy + 0.5) / SS) * 16) / size;
          const [cr, cg, cb, ca] = sample(u, v);
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }
      const o = row + 1 + x * 4;
      raw[o] = a ? Math.round(r / a) : 0;
      raw[o + 1] = a ? Math.round(g / a) : 0;
      raw[o + 2] = a ? Math.round(b / a) : 0;
      raw[o + 3] = Math.round((a / (SS * SS)) * 255);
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

const outDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "icons");
fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, png(size));
  console.log("wrote", file);
}
