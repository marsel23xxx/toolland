/**
 * SVG ke gambar raster. SVG tidak bisa di-decode di worker, jadi digambar di thread utama lewat
 * <img> (skrip dan sumber luar di dalam SVG tidak dijalankan), langsung pada ukuran target agar
 * tetap tajam, lalu diteruskan ke worker sebagai PNG.
 */
import { planResize } from './geometry';
import type { ImageJob } from './types';

/** Batas sisi terpanjang hasil render SVG, agar memori HP aman. */
export const SVG_MAX_SIDE = 8192;

const UNIT_PX: Record<string, number> = {
  '': 1,
  px: 1,
  pt: 4 / 3,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  em: 16,
  ex: 8,
};

function lengthPx(value: string | undefined): number | undefined {
  const m = /^\s*([0-9]*\.?[0-9]+(?:e[-+]?\d+)?)\s*([a-z]*)\s*$/i.exec(value ?? '');
  if (!m) return undefined; // termasuk persen
  const unit = UNIT_PX[m[2].toLowerCase()];
  const px = unit === undefined ? undefined : Number(m[1]) * unit;
  return px && px > 0 ? px : undefined;
}

function rootAttrs(text: string): Record<string, string> {
  const tag = /<svg\b([^>]*)>/i.exec(text)?.[1] ?? '';
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g))
    attrs[m[1].toLowerCase()] = m[3] ?? m[4];
  return attrs;
}

/** Ukuran asli SVG dalam piksel CSS: dari width/height, viewBox, atau 300×150 bawaan browser. */
export function svgSize(text: string): { width: number; height: number } {
  const a = rootAttrs(text);
  const vb = (a.viewbox ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  const vbW = vb.length === 4 && vb[2] > 0 ? vb[2] : undefined;
  const vbH = vb.length === 4 && vb[3] > 0 ? vb[3] : undefined;
  let w = lengthPx(a.width);
  let h = lengthPx(a.height);
  if (vbW && vbH) {
    if (w && !h) h = (w * vbH) / vbW;
    else if (h && !w) w = (h * vbW) / vbH;
    else if (!w && !h) {
      w = vbW;
      h = vbH;
    }
  }
  return { width: Math.max(1, Math.round(w ?? 300)), height: Math.max(1, Math.round(h ?? 150)) };
}

/**
 * Ukuran render SVG: cukup besar untuk hasil akhir (ubah ukuran, atau ikon ICO terbesar)
 * agar worker hanya mengecilkan, tidak memperbesar gambar yang sudah pecah.
 */
export function svgRenderSize(
  size: { width: number; height: number },
  job: Pick<ImageJob, 'resize' | 'icoSizes' | 'format'>,
): { width: number; height: number } {
  let factor = 1;
  if (job.resize) {
    const spec = job.resize.kind === 'box' ? { ...job.resize, enlarge: true } : job.resize;
    const plan = planResize(size.width, size.height, spec);
    factor = Math.max(plan.scaledWidth / plan.crop.width, plan.scaledHeight / plan.crop.height);
  }
  if (job.format === 'ico' && job.icoSizes?.length) {
    factor = Math.max(factor, Math.max(...job.icoSizes) / Math.max(size.width, size.height));
  }
  factor = Math.min(factor, SVG_MAX_SIDE / Math.max(size.width, size.height));
  return {
    width: Math.max(1, Math.round(size.width * factor)),
    height: Math.max(1, Math.round(size.height * factor)),
  };
}

/**
 * Job untuk worker setelah SVG digambar: skala persen sudah diterapkan saat render, jadi tidak
 * boleh diterapkan lagi. Ubah ukuran kotak aman diulang (hasilnya sama). "Pertahankan file asli"
 * dimatikan karena file yang masuk worker bukan file asli pengguna.
 */
export function svgWorkerJob(job: ImageJob): ImageJob {
  return {
    ...job,
    resize: job.resize?.kind === 'scale' ? undefined : job.resize,
    keepIfLarger: false,
  };
}

// Render satu per satu: banyak SVG besar sekaligus bisa menghabiskan memori (kanvas sampai 8192 px).
let queue: Promise<unknown> = Promise.resolve();

/** Gambar SVG ke PNG di ukuran yang dibutuhkan job. Hanya di browser (butuh DOM). */
export function rasterizeSvg(file: File, job: ImageJob): Promise<File> {
  const run = queue.then(() => render(file, job));
  queue = run.catch(() => {});
  return run;
}

async function render(file: File, job: ImageJob): Promise<File> {
  const text = await file.text();
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (doc.querySelector('parsererror') || root.localName !== 'svg') throw new Error('decode');

  const natural = svgSize(text);
  const target = svgRenderSize(natural, job);
  // Tanpa viewBox, isi SVG tidak ikut membesar saat width/height diubah.
  if (!root.hasAttribute('viewBox'))
    root.setAttribute('viewBox', `0 0 ${natural.width} ${natural.height}`);
  root.setAttribute('width', String(target.width));
  root.setAttribute('height', String(target.height));

  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' }),
  );
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode().catch(() => {
      throw new Error('decode');
    });
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('memory');
    ctx.drawImage(img, 0, 0, target.width, target.height);
    const png = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!png) throw new Error('memory');
    return new File([png], file.name, { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}
