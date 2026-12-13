import UTIF from 'utif2';
import { describe, expect, it } from 'vitest';
import { encodeBmp, encodeGif, encodeIco, encodeTiff, lzwEncode, quantize } from './encoders';
import { isSvg, outputName, sameAsInput, sniffFormat } from './format';
import { svgRenderSize, svgSize, svgWorkerJob } from './svg';

const text = (s: string) => new TextEncoder().encode(s);

/** Gambar uji RGBA dari fungsi warna per piksel. */
function image(w: number, h: number, color: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(color(x, y), (y * w + x) * 4);
  return { width: w, height: h, data };
}

/** Decoder LZW GIF sederhana, hanya untuk memeriksa encoder. */
function lzwDecode(blocks: Uint8Array, minCodeSize: number): number[] {
  const bytes: number[] = [];
  for (let i = 0; blocks[i]; i += blocks[i] + 1)
    bytes.push(...blocks.subarray(i + 1, i + 1 + blocks[i]));
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let size = minCodeSize + 1;
  let dict: number[][] = [];
  const reset = () => {
    dict = Array.from({ length: clear + 2 }, (_, i) => [i]);
    size = minCodeSize + 1;
  };
  reset();
  const out: number[] = [];
  let prev: number[] | null = null;
  let bit = 0;
  for (;;) {
    let code = 0;
    for (let b = 0; b < size; b++, bit++) code |= ((bytes[bit >> 3] >> (bit & 7)) & 1) << b;
    if (code === clear) {
      reset();
      prev = null;
      continue;
    }
    if (code === eoi) break;
    const entry: number[] = code < dict.length ? dict[code] : prev ? [...prev, prev[0]] : [];
    out.push(...entry);
    if (prev) dict.push([...prev, entry[0]]);
    prev = entry;
    if (dict.length === 1 << size && size < 12) size++;
  }
  return out;
}

describe('sniffFormat format baru', () => {
  it('TIFF, ICO, dan SVG', () => {
    expect(sniffFormat(text('II*\0\x08\0\0\0'))).toBe('tiff');
    expect(sniffFormat(text('MM\0*\0\0\0\x08'))).toBe('tiff');
    expect(sniffFormat(new Uint8Array([0, 0, 1, 0, 2, 0, 16, 16]))).toBe('ico');
    expect(sniffFormat(text('<svg xmlns="http://www.w3.org/2000/svg">'))).toBe('svg');
    expect(sniffFormat(text('\uFEFF  <?xml version="1.0"?><svg>'))).toBe('svg');
    expect(sniffFormat(text('<html><body>'))).toBe('unknown');
  });
  it('SVG dengan header XML panjang dikenali dari ekstensi', () => {
    const head = text('<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!-- dibuat oleh');
    expect(isSvg({ name: 'logo.svg', type: '' }, head)).toBe(true);
    expect(isSvg({ name: 'data.xml', type: 'text/xml' }, head)).toBe(false);
    expect(isSvg({ name: 'foto.svg', type: 'image/svg+xml' }, new Uint8Array([0xff, 0xd8]))).toBe(
      false,
    );
  });
  it('format "sama seperti asli" dan nama file', () => {
    expect(sameAsInput('svg')).toBe('png');
    // Kompres Gambar ("sama seperti asli") tetap mengubah format non-web ke JPG.
    for (const f of ['tiff', 'gif', 'bmp', 'ico'] as const) expect(sameAsInput(f)).toBe('jpeg');
    expect(sameAsInput('webp')).toBe('webp');
    expect(sameAsInput('heic')).toBe('jpeg');
    expect(outputName('scan.TIFF', 'tiff')).toBe('scan.tif');
    expect(outputName('logo.svg', 'ico')).toBe('logo.ico');
  });
});

describe('encodeBmp', () => {
  it('BMP 24-bit dari bawah ke atas dengan padding 4 byte', () => {
    const img = image(3, 2, (x, y) => [x * 10, y * 100, 7, 255]);
    const bmp = encodeBmp(img);
    const v = new DataView(bmp.buffer);
    expect(String.fromCharCode(bmp[0], bmp[1])).toBe('BM');
    expect(v.getUint32(2, true)).toBe(bmp.length);
    expect(v.getInt32(18, true)).toBe(3);
    expect(v.getInt32(22, true)).toBe(2);
    expect(v.getUint16(28, true)).toBe(24);
    expect(bmp.length).toBe(54 + 12 * 2); // 3 px × 3 byte = 9, dibulatkan ke 12
    // Baris pertama di file = baris bawah gambar (y = 1), urutan BGR.
    expect([...bmp.subarray(54, 60)]).toEqual([7, 100, 0, 7, 100, 10]);
    expect([...bmp.subarray(66, 69)]).toEqual([7, 0, 0]);
  });
});

describe('encodeTiff', () => {
  const check = (alpha: boolean) => {
    const img = image(70, 9, (x, y) => [x * 3, y * 20, (x * y) & 255, alpha ? x * 3 : 255]);
    const buf = encodeTiff(img, alpha);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    const [ifd] = UTIF.decode(ab);
    UTIF.decodeImage(ab, ifd);
    expect([ifd.width, ifd.height]).toEqual([70, 9]);
    expect(ifd.t259).toEqual([8]);
    expect(Buffer.from(UTIF.toRGBA8(ifd)).equals(Buffer.from(img.data))).toBe(true);
  };
  it('RGB lossless (dibaca ulang dengan UTIF)', () => check(false));
  it('RGBA lossless', () => check(true));
  it('gambar besar dibagi beberapa strip', () => {
    const img = image(400, 300, (x, y) => [x & 255, y & 255, 0, 255]);
    const buf = encodeTiff(img, false);
    const ab = buf.buffer.slice(0) as ArrayBuffer;
    const [ifd] = UTIF.decode(ab);
    expect((ifd.t273 as number[]).length).toBeGreaterThan(1);
    UTIF.decodeImage(ab, ifd);
    expect(Buffer.from(UTIF.toRGBA8(ifd)).equals(Buffer.from(img.data))).toBe(true);
  });
});

describe('encodeIco', () => {
  it('direktori ikon berurutan, 256 ditulis sebagai 0', () => {
    const png = (n: number) => new Uint8Array(n).fill(n);
    const ico = encodeIco([
      { size: 256, png: png(30) },
      { size: 16, png: png(10) },
      { size: 32, png: png(20) },
    ]);
    const v = new DataView(ico.buffer);
    expect([v.getUint16(0, true), v.getUint16(2, true), v.getUint16(4, true)]).toEqual([0, 1, 3]);
    expect([ico[6], ico[22], ico[38]]).toEqual([16, 32, 0]);
    const first = v.getUint32(6 + 12, true);
    expect(first).toBe(6 + 3 * 16);
    expect(v.getUint32(6 + 8, true)).toBe(10);
    expect(ico[first]).toBe(10);
    expect(ico.length).toBe(54 + 60);
  });
});

describe('GIF', () => {
  it('LZW bolak-balik, termasuk saat tabel kode penuh', () => {
    const data = new Uint8Array(60000).map((_, i) => (i * 7 + (i >> 5)) % 200);
    const enc = lzwEncode(data, 8);
    expect(lzwDecode(enc, 8)).toEqual([...data]);
    const small = new Uint8Array([0, 1, 1, 1, 0, 0, 2, 3, 3, 3, 3]);
    expect(lzwDecode(lzwEncode(small, 2), 2)).toEqual([...small]);
  });

  it('grafis sedikit warna memakai warna persis, piksel transparan diberi indeks sendiri', () => {
    const img = image(4, 4, (x) =>
      x === 0 ? [0, 0, 0, 0] : x === 1 ? [255, 0, 0, 255] : [0, 0, 255, 255],
    );
    const pal = quantize(img);
    expect(pal.transparent).toBe(2);
    const color = (i: number) => [...pal.colors.subarray(i * 3, i * 3 + 3)];
    expect(color(pal.indices[1])).toEqual([255, 0, 0]);
    expect(color(pal.indices[2])).toEqual([0, 0, 255]);
    expect(pal.indices[0]).toBe(pal.transparent);
  });

  it('foto lebih dari 256 warna dikurangi ke palet 256', () => {
    const img = image(64, 64, (x, y) => [x * 4, y * 4, (x + y) * 2, 255]);
    const pal = quantize(img);
    expect(pal.colors.length / 3).toBeLessThanOrEqual(256);
    expect(pal.transparent).toBe(-1);
    expect(Math.max(...pal.indices)).toBeLessThan(pal.colors.length / 3);
    // Rata-rata warna tetap dekat dengan aslinya.
    let err = 0;
    for (let p = 0; p < 64 * 64; p++) {
      const i = pal.indices[p];
      for (let c = 0; c < 3; c++) err += Math.abs(pal.colors[i * 3 + c] - img.data[p * 4 + c]);
    }
    expect(err / (64 * 64 * 3)).toBeLessThan(12);
  });

  it('file GIF89a lengkap', () => {
    const img = image(5, 3, (x) => (x < 2 ? [0, 0, 0, 0] : [10, 20, 30, 255]));
    const gif = encodeGif(img);
    const v = new DataView(gif.buffer);
    expect(new TextDecoder().decode(gif.subarray(0, 6))).toBe('GIF89a');
    expect([v.getUint16(6, true), v.getUint16(8, true)]).toEqual([5, 3]);
    const tableSize = 2 << (gif[10] & 7);
    const gce = 13 + tableSize * 3;
    expect([...gif.subarray(gce, gce + 4)]).toEqual([0x21, 0xf9, 4, 1]);
    const desc = gce + 8;
    expect(gif[desc]).toBe(0x2c);
    const minCode = gif[desc + 10];
    const pixels = lzwDecode(gif.subarray(desc + 11), minCode);
    expect(pixels).toHaveLength(15);
    expect(pixels[0]).toBe(gif[gce + 6]); // indeks transparan
    expect(gif[gif.length - 1]).toBe(0x3b);
  });
});

describe('ukuran SVG', () => {
  it('dari width/height, satuan, viewBox, atau bawaan 300×150', () => {
    expect(svgSize('<svg width="120" height="80">')).toEqual({ width: 120, height: 80 });
    expect(svgSize('<svg width="1in" height="2cm">')).toEqual({ width: 96, height: 76 });
    expect(svgSize('<svg viewBox="0 0 24 12">')).toEqual({ width: 24, height: 12 });
    expect(svgSize("<svg width='48' viewBox='0,0,24,12'>")).toEqual({ width: 48, height: 24 });
    expect(svgSize('<svg width="100%" height="100%" viewBox="0 0 50 50">')).toEqual({
      width: 50,
      height: 50,
    });
    expect(svgSize('<svg>')).toEqual({ width: 300, height: 150 });
  });
  it('dirender cukup besar untuk hasil akhir', () => {
    const icon = { width: 24, height: 24 };
    expect(svgRenderSize(icon, { format: 'png' })).toEqual(icon);
    expect(
      svgRenderSize(icon, {
        format: 'png',
        resize: { kind: 'box', width: 512, fit: 'inside' },
      }),
    ).toEqual({ width: 512, height: 512 });
    expect(svgRenderSize(icon, { format: 'ico', icoSizes: [16, 256] })).toEqual({
      width: 256,
      height: 256,
    });
    expect(
      svgRenderSize(
        { width: 100, height: 50 },
        { format: 'png', resize: { kind: 'scale', percent: 1e6 } },
      ),
    ).toEqual({ width: 8192, height: 4096 });
  });
  it('skala persen tidak diterapkan dua kali (sudah saat render)', () => {
    const job = {
      format: 'png' as const,
      quality: 85,
      resize: { kind: 'scale' as const, percent: 200 },
    };
    expect(svgRenderSize({ width: 100, height: 50 }, job)).toEqual({ width: 200, height: 100 });
    expect(svgWorkerJob(job).resize).toBeUndefined();
    const box = { kind: 'box' as const, width: 64, fit: 'inside' as const };
    expect(svgWorkerJob({ format: 'png', quality: 85, resize: box }).resize).toEqual(box);
    expect(svgWorkerJob({ format: 'jpeg', quality: 85, keepIfLarger: true }).keepIfLarger).toBe(
      false,
    );
  });
});
