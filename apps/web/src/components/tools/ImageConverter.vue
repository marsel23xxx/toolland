<script setup lang="ts">
/**
 * Konverter gambar untuk halaman utama "Konversi Gambar" dan semua halaman pasangan
 * (PNG ke JPG, HEIC ke JPG, ...). Halaman pasangan hanya berbeda format bawaannya.
 */
import { computed, ref, watch } from 'vue';
import IconShieldCheck from '~icons/lucide/shield-check';
import type { Messages } from '../../i18n';
import { useImageBatch } from '../../lib/image/batch';
import {
  CONVERT_ACCEPT,
  ICO_DEFAULT_SIZES,
  ICO_SIZES,
  OPAQUE,
  type OutputFormat,
} from '../../lib/image/format';
import type { ResizeSpec } from '../../lib/image/geometry';
import type { ImageJob } from '../../lib/image/types';
import type { DropzoneMessages } from '../ui/Dropzone.vue';
import FormatPicker from '../ui/FormatPicker.vue';
import ImageBatchShell from '../ui/ImageBatchShell.vue';

const props = defineProps<{
  m: Messages<'image'>;
  dropzone: DropzoneMessages;
  donate: Messages<'donate'>;
  t: Messages<'convert'>;
  defaultFormat: OutputFormat;
  accept?: string;
}>();

const DEFAULT_QUALITY: Partial<Record<OutputFormat, number>> = { jpeg: 85, webp: 80, avif: 60 };
const format = ref<OutputFormat | 'same'>(props.defaultFormat);
const quality = ref(DEFAULT_QUALITY[props.defaultFormat] ?? 85);
watch(format, (f) => {
  if (f !== 'same' && DEFAULT_QUALITY[f]) quality.value = DEFAULT_QUALITY[f];
});

const icoSizes = ref<number[]>([...ICO_DEFAULT_SIZES]);
const background = ref('#ffffff');

type ResizeMode = 'none' | 'scale' | 'box';
type Fit = 'inside' | 'cover' | 'contain' | 'stretch';
const resizeMode = ref<ResizeMode>('none');
const percent = ref(50);
const width = ref<number | ''>('');
const height = ref<number | ''>('');
const fit = ref<Fit>('inside');
const FITS: Fit[] = ['inside', 'cover', 'contain', 'stretch'];
const fitLabel = (f: Fit) =>
  ({
    inside: props.t.fitInside,
    cover: props.t.fitCover,
    contain: props.t.fitContain,
    stretch: props.t.fitStretch,
  })[f];

const px = (v: number | '') =>
  typeof v === 'number' && v > 0 ? Math.min(16384, Math.round(v)) : undefined;

const isIco = computed(() => format.value === 'ico');
const resize = computed<ResizeSpec | undefined>(() => {
  if (isIco.value) return undefined; // ukuran ikon dipilih sendiri
  if (resizeMode.value === 'scale') {
    const p = Math.min(1000, Math.max(1, Math.round(percent.value || 100)));
    return p === 100 ? undefined : { kind: 'scale', percent: p };
  }
  if (resizeMode.value === 'box') {
    const w = px(width.value);
    const h = px(height.value);
    if (!w && !h) return undefined;
    // Ukuran diketik sendiri: boleh memperbesar gambar kecil.
    return { kind: 'box', width: w, height: h, fit: w && h ? fit.value : 'inside', enlarge: true };
  }
  return undefined;
});

/** Warna latar dipakai untuk format tanpa transparansi, atau ruang kosong mode "beri latar". */
const needsBackground = computed(
  () =>
    format.value === 'same' ||
    (format.value !== 'ico' && OPAQUE[format.value]) ||
    (resize.value?.kind === 'box' && resize.value.fit === 'contain'),
);

const formatHint = computed(() => {
  switch (format.value) {
    case 'png':
      return props.t.losslessHint;
    case 'gif':
      return props.t.gifHint;
    case 'bmp':
      return props.t.bmpHint;
    case 'tiff':
      return props.t.tiffHint;
    case 'ico':
      return props.t.icoHint;
    default:
      return '';
  }
});

const batch = useImageBatch();
const job = computed<ImageJob>(() => ({
  format: format.value,
  quality: quality.value,
  resize: resize.value,
  background: needsBackground.value ? background.value : undefined,
  icoSizes: isIco.value ? [...icoSizes.value].sort((a, b) => a - b) : undefined,
}));
const lastJob = ref('');
const dirty = computed(() => batch.items.length > 0 && JSON.stringify(job.value) !== lastJob.value);

function add(files: File[]) {
  batch.add(files, job.value);
  lastJob.value = JSON.stringify(job.value);
}
function apply() {
  batch.rerun(job.value);
  lastJob.value = JSON.stringify(job.value);
}
function toggleSize(size: number) {
  const has = icoSizes.value.includes(size);
  // Minimal satu ukuran tetap terpilih.
  if (has && icoSizes.value.length === 1) return;
  icoSizes.value = has ? icoSizes.value.filter((s) => s !== size) : [...icoSizes.value, size];
}
</script>

<template>
  <ImageBatchShell
    :batch="batch"
    :m="m"
    :dropzone="dropzone"
    :donate="donate"
    :accept="accept ?? CONVERT_ACCEPT"
    @files="add"
    @prefetch="batch.pool.warmup(format === 'same' ? 'jpeg' : format)"
  >
    <div class="space-y-4" data-convert-options>
      <FormatPicker
        v-model:format="format"
        v-model:quality="quality"
        :label="m.format"
        :quality-label="m.quality"
      >
        <button
          v-if="dirty"
          type="button"
          class="btn btn-primary"
          :disabled="batch.busy"
          @click="apply"
        >
          {{ m.apply }}
        </button>
      </FormatPicker>

      <p v-if="formatHint" class="text-sm text-slate-600 dark:text-slate-400">{{ formatHint }}</p>

      <fieldset v-if="isIco">
        <legend class="label">{{ t.icoSizes }}</legend>
        <div class="flex flex-wrap gap-2">
          <button
            v-for="s in ICO_SIZES"
            :key="s"
            type="button"
            class="btn btn-secondary"
            :class="{ 'btn-active': icoSizes.includes(s) }"
            :aria-pressed="icoSizes.includes(s)"
            :data-ico-size="s"
            @click="toggleSize(s)"
          >
            {{ s }}×{{ s }}
          </button>
        </div>
      </fieldset>

      <div v-if="!isIco" class="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div>
          <label for="cv-resize" class="label">{{ t.resize }}</label>
          <select id="cv-resize" v-model="resizeMode" class="field w-auto">
            <option value="none">{{ t.resizeNone }}</option>
            <option value="scale">{{ t.resizePercent }}</option>
            <option value="box">{{ t.resizeBox }}</option>
          </select>
        </div>
        <div v-if="resizeMode === 'scale'">
          <label for="cv-percent" class="label">{{ t.percent }}</label>
          <input
            id="cv-percent"
            v-model.number="percent"
            type="number"
            min="1"
            max="1000"
            inputmode="numeric"
            class="field w-28"
          />
        </div>
        <template v-if="resizeMode === 'box'">
          <div>
            <label for="cv-width" class="label">{{ t.width }}</label>
            <input
              id="cv-width"
              v-model.number="width"
              type="number"
              min="1"
              max="16384"
              inputmode="numeric"
              class="field w-28"
            />
          </div>
          <div>
            <label for="cv-height" class="label">{{ t.height }}</label>
            <input
              id="cv-height"
              v-model.number="height"
              type="number"
              min="1"
              max="16384"
              inputmode="numeric"
              class="field w-28"
            />
          </div>
          <div v-if="px(width) && px(height)">
            <label for="cv-fit" class="label">{{ t.fit }}</label>
            <select id="cv-fit" v-model="fit" class="field w-auto">
              <option v-for="f in FITS" :key="f" :value="f">{{ fitLabel(f) }}</option>
            </select>
          </div>
        </template>
        <div v-if="needsBackground">
          <label for="cv-bg" class="label">{{ t.background }}</label>
          <input
            id="cv-bg"
            v-model="background"
            type="color"
            class="h-10 w-16 cursor-pointer rounded-md border border-rule bg-transparent"
          />
        </div>
      </div>
      <p v-if="resizeMode === 'box' && !isIco" class="text-sm text-slate-600 dark:text-slate-400">
        {{ t.sizeHint }}
      </p>

      <p class="flex items-start gap-2 text-sm text-slate-600 dark:text-slate-400">
        <IconShieldCheck class="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden="true" />
        <span>{{ t.metadata }} {{ t.inputs }}</span>
      </p>
    </div>
  </ImageBatchShell>
</template>
