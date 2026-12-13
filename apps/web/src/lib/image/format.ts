import { fileName } from '../names';

export const OUTPUT_FORMATS = ['jpeg', 'png', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'ico'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];
export type InputFormat = OutputFormat | 'heic' | 'svg' | 'unknown';

export const MIME: Record<OutputFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
};

export const EXT: Record<OutputFormat, string> = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  avif: 'avif',
  gif: 'gif',
  bmp: 'bmp',
  tiff: 'tif',
  ico: 'ico',
};

export const FORMAT_LABEL: Record<OutputFormat, string> = {
  jpeg: 'JPG',
  png: 'PNG',
  webp: 'WebP',
  avif: 'AVIF',
  gif: 'GIF',
  bmp: 'BMP',
  tiff: 'TIFF',
  ico: 'ICO',
};

/** Format yang mendukung pengaturan kualitas (lossy). */
export const LOSSY: Record<OutputFormat, boolean> = {
  jpeg: true,
  png: false,
  webp: true,
  avif: true,
  gif: false,
  bmp: false,
  tiff: false,
  ico: false,
};

/** Format tanpa transparansi: area transparan diisi warna latar. */
export const OPAQUE: Record<OutputFormat, boolean> = {
  jpeg: true,
  png: false,
  webp: false,
  avif: false,
  gif: false,
  bmp: true,
  tiff: false,
  ico: false,
};

/** Ukuran ikon yang bisa dipilih untuk file .ico. */
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256] as const;
export const ICO_DEFAULT_SIZES = [16, 32, 48, 256];

/** Input gambar umum (kompres, kolase, JPG ke PDF), termasuk HEIC dari iPhone. */
export const IMAGE_ACCEPT = 'image/*,.heic,.heif,.avif,.webp';

/** Input konverter gambar: ditambah TIFF, SVG, ICO, BMP, dan GIF. */
export const CONVERT_ACCEPT = `${IMAGE_ACCEPT},.tif,.tiff,.svg,.ico,.bmp,.gif`;

/** Format yang dipertahankan saat memilih "sama seperti asli" (dipakai Kompres Gambar). */
const KEEP_FORMATS: readonly OutputFormat[] = ['jpeg', 'png', 'webp', 'avif'];

const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'];

/** Tebak format dari magic bytes (bukan dari ekstensi atau tipe MIME). */
export function sniffFormat(head: Uint8Array): InputFormat {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 3) === 'GIF') return 'gif';
  if (ascii(0, 2) === 'BM') return 'bmp';
  if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') return 'tiff';
  // ICONDIR: reserved 0, tipe 1 (ikon), jumlah gambar > 0
  if (head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0 && head[4] + head[5] > 0)
    return 'ico';
  if (ascii(4, 8) === 'ftyp') {
    // brand utama + daftar brand kompatibel dalam kotak ftyp
    const size = Math.min(
      (head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3],
      head.length,
    );
    const brands: string[] = [ascii(8, 12)];
    for (let i = 16; i + 4 <= size; i += 4) brands.push(ascii(i, i + 4));
    if (brands.includes('avif') || brands.includes('avis')) return 'avif';
    if (brands.some((b) => HEIC_BRANDS.includes(b)) || brands.includes('mif1')) return 'heic';
  }
  // SVG adalah teks XML: <svg ...> atau <?xml ...?> / komentar / doctype lalu <svg>.
  const text = new TextDecoder()
    .decode(head)
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (/^<svg[\s>]/i.test(text) || (/^<(\?xml|!--|!DOCTYPE)/i.test(text) && /<svg/i.test(text)))
    return 'svg';
  return 'unknown';
}

/** File SVG? Dari isi awal, tipe MIME, atau ekstensi (XML panjang bisa menaruh <svg> setelah 64 byte). */
export function isSvg(file: { name: string; type: string }, head: Uint8Array): boolean {
  if (sniffFormat(head) === 'svg') return true;
  const text = new TextDecoder()
    .decode(head)
    .replace(/^\uFEFF/, '')
    .trimStart();
  return (
    text.startsWith('<') && (file.type === 'image/svg+xml' || /\.svgz?$/i.test(file.name.trim()))
  );
}

/**
 * Format keluaran bila pengguna memilih "sama seperti asli". Hanya format web yang dipertahankan;
 * HEIC, GIF, BMP, TIFF, dan ICO menjadi JPG (seperti sebelumnya di Kompres Gambar), SVG menjadi PNG.
 */
export function sameAsInput(input: InputFormat): OutputFormat {
  if (input === 'svg') return 'png';
  return (KEEP_FORMATS as readonly string[]).includes(input) ? (input as OutputFormat) : 'jpeg';
}

/** Nama file hasil: foto.HEIC -> foto.jpg, dengan akhiran opsional. */
export function outputName(original: string, format: OutputFormat, suffix = ''): string {
  const base = original.replace(/\.[^./\\]+$/, '') || fileName('image');
  return `${base}${suffix}.${EXT[format]}`;
}
