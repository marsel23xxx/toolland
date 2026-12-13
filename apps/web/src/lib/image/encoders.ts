/**
 * Encoder format gambar sederhana yang tidak disediakan codec WASM: BMP, TIFF, ICO, dan GIF.
 * Semua bekerja pada piksel RGBA 8-bit (seperti ImageData) dan tidak menyimpan metadata apa pun.
 */
import { zlibSync } from 'fflate';

export interface Pixels {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

// ---------- BMP ----------

/** BMP 24-bit tanpa kompresi (paling kompatibel). Alpha diabaikan; komposisikan latar dulu. */
export function encodeBmp(img: Pixels): Uint8Array {
  const { width: w, height: h, data } = img;
  const stride = (w * 3 + 3) & ~3;
  const size = 54 + stride * h;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out[0] = 0x42; // B
  out[1] = 0x4d; // M
  v.setUint32(2, size, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, w, true);
  v.setInt32(22, h, true); // positif: baris dari bawah ke atas
  v.setUint16(26, 1, true);
  v.setUint16(28, 24, true);
  v.setUint32(34, stride * h, true);
  v.setUint32(38, 2835, true); // 72 dpi
  v.setUint32(42, 2835, true);
  for (let y = 0; y < h; y++) {
    let o = 54 + (h - 1 - y) * stride;
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      out[o++] = data[i + 2];
      out[o++] = data[i + 1];
      out[o++] = data[i];
    }
  }
  return out;
}

// ---------- TIFF ----------

/**
 * TIFF RGB/RGBA 8-bit, kompresi Deflate dengan predictor horizontal (lossless, ukurannya mirip
 * PNG). Dibaca oleh Photoshop, GIMP, LibreOffice, Preview macOS, dan aplikasi cetak.
 */
export function encodeTiff(img: Pixels, alpha: boolean): Uint8Array {
  const { width: w, height: h, data } = img;
  const spp = alpha ? 4 : 3;
  const rowBytes = w * spp;
  // Strip sekitar 256 KB agar pembaca TIFF tidak perlu memori besar sekaligus.
  const rowsPerStrip = Math.max(1, Math.min(h, Math.floor((256 * 1024) / rowBytes)));
  const strips: Uint8Array[] = [];
  for (let y0 = 0; y0 < h; y0 += rowsPerStrip) {
    const rows = Math.min(rowsPerStrip, h - y0);
    const raw = new Uint8Array(rows * rowBytes);
    for (let r = 0; r < rows; r++) {
      const src = (y0 + r) * w * 4;
      const dst = r * rowBytes;
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < spp; c++) raw[dst + x * spp + c] = data[src + x * 4 + c];
      }
      // Predictor 2: simpan selisih dengan piksel di kirinya.
      for (let i = rowBytes - 1; i >= spp; i--)
        raw[dst + i] = (raw[dst + i] - raw[dst + i - spp]) & 255;
    }
    strips.push(zlibSync(raw, { level: 6 }));
  }

  type Tag = [tag: number, type: 3 | 4 | 5, values: number[]];
  const SHORT = 3;
  const LONG = 4;
  const RATIONAL = 5;
  const tags: Tag[] = [
    [256, LONG, [w]],
    [257, LONG, [h]],
    [258, SHORT, Array(spp).fill(8)],
    [259, SHORT, [8]], // Deflate
    [262, SHORT, [2]], // RGB
    [273, LONG, strips.map(() => 0)], // diisi setelah posisi diketahui
    [277, SHORT, [spp]],
    [278, LONG, [rowsPerStrip]],
    [279, LONG, strips.map((s) => s.length)],
    [282, RATIONAL, [72, 1]],
    [283, RATIONAL, [72, 1]],
    [284, SHORT, [1]],
    [296, SHORT, [2]], // inci
    [317, SHORT, [2]], // predictor horizontal
  ];
  if (alpha) tags.push([338, SHORT, [2]]); // alpha tidak dikalikan (unassociated)

  const unit = (t: number) => (t === SHORT ? 2 : t === LONG ? 4 : 8);
  const count = (t: Tag) => (t[1] === RATIONAL ? t[2].length / 2 : t[2].length);
  const bytes = (t: Tag) => count(t) * unit(t[1]);
  const ifdSize = 2 + tags.length * 12 + 4;
  let extra = 8 + ifdSize;
  const extraOffset = new Map<number, number>();
  for (const t of tags) {
    if (bytes(t) > 4) {
      extraOffset.set(t[0], extra);
      extra += bytes(t) + (bytes(t) & 1);
    }
  }
  let pos = extra;
  const stripOffsets = strips.map((s) => {
    const at = pos;
    pos += s.length;
    return at;
  });
  tags[5][2] = stripOffsets;

  const out = new Uint8Array(pos);
  const v = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0]); // "II*\0", little-endian
  v.setUint32(4, 8, true);
  v.setUint16(8, tags.length, true);
  const write = (t: Tag, at: number) => {
    t[2].forEach((n, i) => {
      if (t[1] === SHORT) v.setUint16(at + i * 2, n, true);
      else v.setUint32(at + i * 4, n, true);
    });
  };
  tags.forEach((t, i) => {
    const e = 10 + i * 12;
    v.setUint16(e, t[0], true);
    v.setUint16(e + 2, t[1], true);
    v.setUint32(e + 4, count(t), true);
    const off = extraOffset.get(t[0]);
    if (off === undefined) write(t, e + 8);
    else {
      v.setUint32(e + 8, off, true);
      write(t, off);
    }
  });
  v.setUint32(10 + tags.length * 12, 0, true); // tidak ada IFD berikutnya
  strips.forEach((s, i) => out.set(s, stripOffsets[i]));
  return out;
}

// ---------- ICO ----------

/** Gabungkan beberapa PNG persegi menjadi satu file .ico (format PNG-in-ICO, Windows Vista+). */
export function encodeIco(images: { size: number; png: Uint8Array }[]): Uint8Array {
  const sorted = [...images].sort((a, b) => a.size - b.size);
  const header = 6 + sorted.length * 16;
  const total = header + sorted.reduce((s, i) => s + i.png.length, 0);
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint16(2, 1, true); // tipe ikon
  v.setUint16(4, sorted.length, true);
  let offset = header;
  sorted.forEach((img, i) => {
    const e = 6 + i * 16;
    out[e] = img.size >= 256 ? 0 : img.size; // 0 berarti 256
    out[e + 1] = img.size >= 256 ? 0 : img.size;
    v.setUint16(e + 4, 1, true); // planes
    v.setUint16(e + 6, 32, true); // bit per piksel
    v.setUint32(e + 8, img.png.length, true);
    v.setUint32(e + 12, offset, true);
    out.set(img.png, offset);
    offset += img.png.length;
  });
  return out;
}

// ---------- GIF ----------

export interface Palette {
  /** RGB berurutan, maksimal 256 warna. */
  colors: Uint8Array;
  /** Indeks warna transparan, atau -1. */
  transparent: number;
  /** Indeks palet per piksel. */
  indices: Uint8Array;
}

/**
 * Kurangi warna ke maksimal 256 untuk GIF. Gambar dengan warna sedikit (grafis, logo) memakai
 * warna aslinya persis; foto memakai median cut dan dithering Floyd–Steinberg.
 * Piksel dengan alpha < 128 menjadi transparan (GIF hanya punya transparansi 1 bit).
 */
export function quantize(img: Pixels): Palette {
  const { width: w, height: h, data } = img;
  const n = w * h;
  let hasTransparent = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 128) {
      hasTransparent = true;
      break;
    }
  }
  const limit = hasTransparent ? 255 : 256;
  const indices = new Uint8Array(n);

  // Warna persis bila jumlahnya cukup.
  const exact = new Map<number, number>();
  for (let p = 0, i = 0; p < n && exact.size <= limit; p++, i += 4) {
    if (data[i + 3] < 128) continue;
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    if (!exact.has(key)) exact.set(key, exact.size);
  }
  if (exact.size <= limit) {
    const count = exact.size + (hasTransparent ? 1 : 0);
    const colors = new Uint8Array(Math.max(1, count) * 3);
    for (const [key, idx] of exact) {
      colors[idx * 3] = key >> 16;
      colors[idx * 3 + 1] = (key >> 8) & 255;
      colors[idx * 3 + 2] = key & 255;
    }
    const transparent = hasTransparent ? exact.size : -1;
    for (let p = 0, i = 0; p < n; p++, i += 4) {
      indices[p] =
        data[i + 3] < 128
          ? transparent
          : exact.get((data[i] << 16) | (data[i + 1] << 8) | data[i + 2])!;
    }
    return { colors, transparent, indices };
  }

  // Median cut pada histogram 5 bit per kanal.
  const hist = new Uint32Array(32768);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    hist[((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3)]++;
  }
  const bins: number[] = [];
  for (let k = 0; k < 32768; k++) if (hist[k]) bins.push(k);
  const ch = (k: number, c: number) => (k >> (10 - c * 5)) & 31;

  interface Box {
    bins: number[];
    count: number;
    range: number;
    axis: number;
  }
  const makeBox = (list: number[]): Box => {
    const lo = [31, 31, 31];
    const hi = [0, 0, 0];
    let count = 0;
    for (const k of list) {
      count += hist[k];
      for (let c = 0; c < 3; c++) {
        const val = ch(k, c);
        if (val < lo[c]) lo[c] = val;
        if (val > hi[c]) hi[c] = val;
      }
    }
    const ranges = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    const axis = ranges.indexOf(Math.max(...ranges));
    return { bins: list, count, range: ranges[axis], axis };
  };
  const boxes: Box[] = [makeBox(bins)];
  while (boxes.length < limit) {
    // Belah kotak dengan rentang x jumlah piksel terbesar.
    let best = -1;
    let score = 0;
    boxes.forEach((b, i) => {
      const s = b.range * b.count;
      if (b.bins.length > 1 && s > score) {
        score = s;
        best = i;
      }
    });
    if (best < 0) break;
    const box = boxes[best];
    const sorted = box.bins.sort((a, b) => ch(a, box.axis) - ch(b, box.axis));
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < sorted.length - 1; i++) {
      acc += hist[sorted[i]];
      if (acc >= box.count / 2) {
        cut = i + 1;
        break;
      }
      cut = i + 1;
    }
    boxes.splice(best, 1, makeBox(sorted.slice(0, cut)), makeBox(sorted.slice(cut)));
  }

  const count = boxes.length + (hasTransparent ? 1 : 0);
  const colors = new Uint8Array(count * 3);
  boxes.forEach((b, idx) => {
    let r = 0;
    let g = 0;
    let bl = 0;
    for (const k of b.bins) {
      const c = hist[k];
      r += ((ch(k, 0) << 3) + 4) * c;
      g += ((ch(k, 1) << 3) + 4) * c;
      bl += ((ch(k, 2) << 3) + 4) * c;
    }
    colors[idx * 3] = Math.round(r / b.count);
    colors[idx * 3 + 1] = Math.round(g / b.count);
    colors[idx * 3 + 2] = Math.round(bl / b.count);
  });
  const transparent = hasTransparent ? boxes.length : -1;

  // Warna terdekat, disimpan per kunci 5 bit agar cepat.
  const cache = new Int16Array(32768).fill(-1);
  const nearest = (r: number, g: number, b: number) => {
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    if (cache[key] >= 0) return cache[key];
    let best = 0;
    let dist = Infinity;
    for (let i = 0; i < boxes.length; i++) {
      const dr = colors[i * 3] - r;
      const dg = colors[i * 3 + 1] - g;
      const db = colors[i * 3 + 2] - b;
      const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
      if (d < dist) {
        dist = d;
        best = i;
      }
    }
    cache[key] = best;
    return best;
  };

  // Dithering Floyd–Steinberg dengan dua baris galat.
  let cur = new Float32Array((w + 2) * 3);
  let next = new Float32Array((w + 2) * 3);
  const clamp = (x: number) => (x < 0 ? 0 : x > 255 ? 255 : x);
  for (let y = 0; y < h; y++) {
    next.fill(0);
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 4;
      if (data[i + 3] < 128) {
        indices[p] = transparent;
        continue;
      }
      const e = (x + 1) * 3;
      const r = clamp(data[i] + cur[e]);
      const g = clamp(data[i + 1] + cur[e + 1]);
      const b = clamp(data[i + 2] + cur[e + 2]);
      const idx = nearest(r, g, b);
      indices[p] = idx;
      const er = r - colors[idx * 3];
      const eg = g - colors[idx * 3 + 1];
      const eb = b - colors[idx * 3 + 2];
      const spread = (arr: Float32Array, at: number, f: number) => {
        arr[at] += er * f;
        arr[at + 1] += eg * f;
        arr[at + 2] += eb * f;
      };
      spread(cur, e + 3, 7 / 16);
      spread(next, e - 3, 3 / 16);
      spread(next, e, 5 / 16);
      spread(next, e + 3, 1 / 16);
    }
    [cur, next] = [next, cur];
  }
  return { colors, transparent, indices };
}

/** Kompresi LZW GIF: kode variabel 3–12 bit, dibungkus sub-blok maksimal 255 byte. */
export function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  let out = new Uint8Array(Math.max(1024, indices.length >> 1));
  let len = 0;
  const put = (b: number) => {
    if (len === out.length) {
      const grown = new Uint8Array(out.length * 2);
      grown.set(out);
      out = grown;
    }
    out[len++] = b;
  };
  const block = new Uint8Array(255);
  let blen = 0;
  const flush = () => {
    if (!blen) return;
    put(blen);
    for (let i = 0; i < blen; i++) put(block[i]);
    blen = 0;
  };
  let bits = 0;
  let nbits = 0;
  const emit = (code: number, size: number) => {
    bits |= code << nbits;
    nbits += size;
    while (nbits >= 8) {
      block[blen++] = bits & 255;
      bits >>>= 8;
      nbits -= 8;
      if (blen === 255) flush();
    }
  };
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let nextCode = eoi + 1;
  let codeSize = minCodeSize + 1;
  let table = new Map<number, number>();
  emit(clear, codeSize);
  if (indices.length) {
    let cur = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (cur << 8) | k;
      const found = table.get(key);
      if (found !== undefined) {
        cur = found;
        continue;
      }
      emit(cur, codeSize);
      if (nextCode === 4096) {
        emit(clear, codeSize);
        nextCode = eoi + 1;
        codeSize = minCodeSize + 1;
        table = new Map();
      } else {
        if (nextCode >= 1 << codeSize) codeSize++;
        table.set(key, nextCode++);
      }
      cur = k;
    }
    emit(cur, codeSize);
  }
  emit(eoi, codeSize);
  if (nbits > 0) {
    block[blen++] = bits & 255;
    if (blen === 255) flush();
  }
  flush();
  put(0); // akhir data
  return out.slice(0, len);
}

/** GIF89a statis satu frame. */
export function encodeGif(img: Pixels): Uint8Array {
  if (img.width > 65535 || img.height > 65535) throw new RangeError('GIF terlalu besar');
  const pal = quantize(img);
  const colorCount = pal.colors.length / 3;
  const depth = Math.max(1, Math.ceil(Math.log2(Math.max(2, colorCount))));
  const tableSize = 1 << depth;
  const head: number[] = [];
  const u16 = (n: number) => head.push(n & 255, n >> 8);
  head.push(...[...'GIF89a'].map((c) => c.charCodeAt(0)));
  u16(img.width);
  u16(img.height);
  head.push(0x80 | ((depth - 1) << 4) | (depth - 1), 0, 0);
  for (let i = 0; i < tableSize * 3; i++) head.push(pal.colors[i] ?? 0);
  if (pal.transparent >= 0) head.push(0x21, 0xf9, 4, 1, 0, 0, pal.transparent, 0);
  head.push(0x2c, 0, 0, 0, 0);
  u16(img.width);
  u16(img.height);
  head.push(0);
  const minCodeSize = Math.max(2, depth);
  head.push(minCodeSize);
  const lzw = lzwEncode(pal.indices, minCodeSize);
  const out = new Uint8Array(head.length + lzw.length + 1);
  out.set(head);
  out.set(lzw, head.length);
  out[out.length - 1] = 0x3b; // trailer
  return out;
}
