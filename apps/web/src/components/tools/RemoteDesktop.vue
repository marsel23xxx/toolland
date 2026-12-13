<script setup lang="ts">
/**
 * Remote Desktop tahap 1: pemilik layar membagikan layar ke satu penonton atas persetujuannya.
 * Layar, suara, chat, dan file berjalan peer-to-peer (lib/remote); server hanya signaling.
 * Halaman web tidak bisa mengendalikan mouse/keyboard komputer lain (lihat
 * docs/roadmap-remote-desktop.md).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { ToolMessages } from '../../i18n';
import { fill, formatBytes } from '../../lib/format';
import { type ConnState, RemotePeer } from '../../lib/remote/peer';
import {
  type CloseReason,
  formatCode,
  type IceServers,
  parseCode,
  RemoteSignal,
  remoteUrl,
  type ServerMsg,
} from '../../lib/remote/signal';
import type { Progress } from '../../lib/remote/transfer';

const props = defineProps<{ m: Record<string, string>; locale: 'id' | 'en' }>();
const m = props.m as ToolMessages<'remote'>;

type Phase = 'home' | 'starting' | 'hosting' | 'joining' | 'waiting' | 'session' | 'ended';
const phase = ref<Phase>('home');
const role = ref<'host' | 'viewer'>('host');
const agree = ref(false);
const error = ref('');

// Pemilik layar
const code = ref('');
const request = ref<string | null>(null);
const viewerName = ref('');
const codeCopied = ref(false);
const screen = shallowRef<MediaStreamTrack | null>(null);
let systemAudio: MediaStreamTrack | null = null;

// Penonton
const codeInput = ref('');
const name = ref('');
const fit = ref(true);
const videoEl = ref<HTMLVideoElement | null>(null);
const audioEl = ref<HTMLAudioElement | null>(null);
const stageEl = ref<HTMLElement | null>(null);
const hasVideo = ref(false);

// Bersama
const conn = ref<ConnState>('connecting');
const ready = ref(false);
const endReason = ref<CloseReason>('');
const micOn = ref(false);
let micTrack: MediaStreamTrack | null = null;
let ice: IceServers = [];
let signal: RemoteSignal | null = null;
let peer: RemotePeer | null = null;

interface ChatLine {
  me: boolean;
  text: string;
}
const chat = ref<ChatLine[]>([]);
const chatInput = ref('');
const unread = ref(0);
const chatEl = ref<HTMLElement | null>(null);

interface Transfer {
  key: string;
  id: number;
  out: boolean;
  name: string;
  size: number;
  done: number;
  status: 'sending' | 'done' | 'failed';
  url?: string;
}
const transfers = ref<Transfer[]>([]);
const fileInput = ref<HTMLInputElement | null>(null);

const reasonText = computed(
  () => (m as Record<string, string>)[`end_${endReason.value.replace(/-/g, '_')}`] ?? m.end_network,
);

// ---------- judul tab: tanda pesan/permintaan baru ----------

let baseTitle = '';
function updateTitle() {
  if (!baseTitle) baseTitle = document.title;
  const n = unread.value + (request.value ? 1 : 0);
  document.title = n && document.hidden ? `(${n}) ${baseTitle}` : baseTitle;
}
function onVisible() {
  if (!document.hidden) unread.value = 0;
  updateTitle();
}

// ---------- signaling ----------

function onMessage(msg: ServerMsg) {
  switch (msg.t) {
    case 'code':
      code.value = msg.code;
      ice = msg.ice ?? [];
      phase.value = 'hosting';
      break;
    case 'request':
      request.value = msg.name;
      updateTitle();
      break;
    case 'waiting':
      phase.value = 'waiting';
      break;
    case 'accepted':
      ice = msg.ice ?? [];
      openPeer();
      phase.value = 'session';
      break;
    case 'viewer-joined':
      viewerName.value = request.value ?? '';
      request.value = null;
      updateTitle();
      openPeer();
      phase.value = 'session';
      break;
    case 'viewer-left':
      request.value = null;
      updateTitle();
      if (phase.value === 'session') {
        closePeer();
        phase.value = 'hosting';
        error.value = fill(m.viewerLeft, { name: viewerName.value });
      }
      break;
    case 'signal':
      void peer?.signal(msg.data);
      break;
  }
}

function onClose(reason: CloseReason) {
  signal = null;
  finish(reason);
}

function openPeer() {
  closePeer();
  ready.value = false;
  chat.value = [];
  const p = new RemotePeer(role.value, ice, {
    signal: (data) => signal?.send({ t: 'signal', data }),
    stream: (s) => {
      if (role.value === 'viewer') {
        hasVideo.value = s.getVideoTracks().length > 0;
        void nextTick(() => {
          if (videoEl.value && videoEl.value.srcObject !== s) videoEl.value.srcObject = s;
        });
      } else if (audioEl.value && audioEl.value.srcObject !== s) audioEl.value.srcObject = s;
    },
    state: (s) => (conn.value = s),
    ready: () => (ready.value = true),
    chat: (text) => {
      chat.value.push({ me: false, text });
      if (document.hidden) unread.value++;
      updateTitle();
      void scrollChat();
    },
    incoming: {
      start: (pr) => upsert(pr, false),
      progress: (pr) => upsert(pr, false),
      file: (f) => {
        const t = transfers.value.find((x) => x.key === `in-${f.id}`);
        if (t) {
          t.status = 'done';
          t.done = t.size;
          t.url = URL.createObjectURL(f.blob);
        }
      },
      failed: (id) => setStatus(`in-${id}`, 'failed'),
    },
    outgoing: {
      progress: (pr) => upsert(pr, true),
      done: (id) => setStatus(`out-${id}`, 'done'),
      failed: (id) => setStatus(`out-${id}`, 'failed'),
    },
  });
  if (role.value === 'host' && screen.value) p.startHost(screen.value, systemAudio);
  void p.setMic(micOn.value ? micTrack : null);
  peer = p;
}

function closePeer() {
  peer?.close();
  peer = null;
  ready.value = false;
  hasVideo.value = false;
  if (videoEl.value) videoEl.value.srcObject = null;
  if (audioEl.value) audioEl.value.srcObject = null;
}

// ---------- pemilik layar ----------

async function startHost() {
  error.value = '';
  if (!agree.value) {
    error.value = m.agreeFirst;
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    error.value = m.noScreenShare;
    return;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: true,
    });
  } catch {
    error.value = m.shareCancelled;
    return;
  }
  screen.value = stream.getVideoTracks()[0];
  systemAudio = stream.getAudioTracks()[0] ?? null;
  // Pengguna menekan "Berhenti berbagi" milik browser.
  screen.value.addEventListener('ended', () => stop('stopped'));
  role.value = 'host';
  phase.value = 'starting';
  signal = new RemoteSignal(remoteUrl(), { t: 'host' }, onMessage, onClose);
}

/** Ganti layar/jendela yang dibagikan tanpa memutus penonton. */
async function changeScreen() {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    const old = screen.value;
    screen.value = track;
    track.addEventListener('ended', () => stop('stopped'));
    await peer?.setScreen(track);
    if (old) {
      old.onended = null;
      old.stop();
    }
  } catch {
    // Dibatalkan.
  }
}

function accept() {
  signal?.send({ t: 'accept' });
}
function deny() {
  signal?.send({ t: 'deny' });
  request.value = null;
  updateTitle();
}
function kick() {
  signal?.send({ t: 'kick' });
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(formatCode(code.value));
    codeCopied.value = true;
    setTimeout(() => (codeCopied.value = false), 2000);
  } catch {
    // Clipboard tidak diizinkan; kode tetap terlihat.
  }
}

// ---------- penonton ----------

const codeValid = computed(() => parseCode(codeInput.value) !== null);

function join() {
  error.value = '';
  const c = parseCode(codeInput.value);
  if (!c) {
    error.value = m.codeInvalid;
    return;
  }
  if (!name.value.trim()) {
    error.value = m.nameRequired;
    return;
  }
  role.value = 'viewer';
  phase.value = 'joining';
  signal = new RemoteSignal(
    remoteUrl(),
    { t: 'join', code: c, name: name.value.trim() },
    onMessage,
    onClose,
  );
}

async function fullscreen() {
  const el = stageEl.value;
  if (!el) return;
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
  else await el.requestFullscreen?.().catch(() => undefined);
}

// ---------- bersama ----------

async function toggleMic() {
  if (micOn.value) {
    micOn.value = false;
    await peer?.setMic(null);
    return;
  }
  try {
    if (!micTrack || micTrack.readyState === 'ended') {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      micTrack = s.getAudioTracks()[0];
    }
    micOn.value = true;
    await peer?.setMic(micTrack);
  } catch {
    error.value = m.micDenied;
  }
}

async function scrollChat() {
  await nextTick();
  chatEl.value?.scrollTo({ top: chatEl.value.scrollHeight });
}

function sendChat() {
  const text = chatInput.value;
  if (peer?.chat(text)) {
    chat.value.push({ me: true, text: text.trim() });
    chatInput.value = '';
    void scrollChat();
  }
}

function upsert(p: Progress, out: boolean) {
  const key = `${out ? 'out' : 'in'}-${p.id}`;
  const t = transfers.value.find((x) => x.key === key);
  if (t) t.done = p.done;
  else
    transfers.value.unshift({
      key,
      id: p.id,
      out,
      name: p.name,
      size: p.size,
      done: p.done,
      status: 'sending',
    });
}

function setStatus(key: string, status: Transfer['status']) {
  const t = transfers.value.find((x) => x.key === key);
  if (t) t.status = status;
}

function pickFiles(e: Event) {
  const input = e.target as HTMLInputElement;
  for (const f of input.files ?? []) {
    if (!peer) break;
    const id = peer.sendFile(f);
    upsert({ id, name: f.name, size: f.size, done: 0 }, true);
  }
  input.value = '';
}

const percent = (t: Transfer) => (t.size ? Math.round((t.done / t.size) * 100) : 100);

function cleanup() {
  closePeer();
  signal?.close();
  signal = null;
  screen.value?.stop();
  screen.value = null;
  systemAudio?.stop();
  systemAudio = null;
  micTrack?.stop();
  micTrack = null;
  micOn.value = false;
  request.value = null;
}

function revokeFiles() {
  for (const t of transfers.value) if (t.url) URL.revokeObjectURL(t.url);
}

function finish(reason: CloseReason) {
  cleanup();
  endReason.value = reason;
  phase.value = 'ended';
  updateTitle();
}

/** Keluar atas kemauan sendiri. */
function stop(reason: 'stopped' | 'left') {
  if (phase.value === 'ended' || phase.value === 'home') return;
  finish(reason);
}

function restart() {
  revokeFiles();
  transfers.value = [];
  chat.value = [];
  code.value = '';
  error.value = '';
  agree.value = false;
  phase.value = 'home';
}

function beforeUnload(e: BeforeUnloadEvent) {
  if (phase.value === 'session') e.preventDefault();
}

onMounted(() => {
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('beforeunload', beforeUnload);
});
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisible);
  window.removeEventListener('beforeunload', beforeUnload);
  cleanup();
  revokeFiles();
});

const sizeText = (n: number) => formatBytes(n, props.locale);
const showCode = computed(() => formatCode(code.value));
</script>

<template>
  <div class="space-y-4" data-remote :data-remote-phase="phase">
    <!-- Peringatan penipuan: selalu tampil -->
    <aside
      class="rounded-md border border-secang bg-secang/10 p-4 text-sm dark:border-[#e98a98]"
      role="note"
      data-remote-warning
    >
      <p class="font-semibold">⚠️ {{ m.warnTitle }}</p>
      <ul class="mt-2 list-disc space-y-1 pl-5">
        <li>{{ m.warn1 }}</li>
        <li>{{ m.warn2 }}</li>
        <li>{{ m.warn3 }}</li>
      </ul>
      <p class="mt-2 text-xs text-ink-2">{{ m.disclaimer }}</p>
    </aside>

    <!-- Beranda -->
    <section v-if="phase === 'home'" class="grid gap-4 md:grid-cols-2">
      <div class="card space-y-3">
        <h2 class="font-display text-xl">{{ m.hostTitle }}</h2>
        <p class="text-sm text-ink-2">{{ m.hostDesc }}</p>
        <label class="flex items-start gap-2 text-sm">
          <input
            v-model="agree"
            type="checkbox"
            class="mt-1 size-4 accent-brand-600"
            data-remote-agree
          />
          <span>{{ m.agree }}</span>
        </label>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!agree"
          data-remote-host
          @click="startHost"
        >
          {{ m.hostBtn }}
        </button>
      </div>
      <form class="card space-y-3" @submit.prevent="join">
        <h2 class="font-display text-xl">{{ m.viewTitle }}</h2>
        <p class="text-sm text-ink-2">{{ m.viewDesc }}</p>
        <div>
          <label class="label" for="remote-code">{{ m.codeLabel }}</label>
          <input
            id="remote-code"
            v-model="codeInput"
            class="field w-full font-mono tracking-widest"
            inputmode="numeric"
            autocomplete="off"
            placeholder="123 456 789"
            maxlength="13"
            data-remote-code-input
          />
        </div>
        <div>
          <label class="label" for="remote-name">{{ m.nameLabel }}</label>
          <input
            id="remote-name"
            v-model="name"
            class="field w-full"
            maxlength="40"
            autocomplete="name"
            data-remote-name
          />
        </div>
        <button
          type="submit"
          class="btn btn-primary"
          :disabled="!codeValid || !name.trim()"
          data-remote-join
        >
          {{ m.viewBtn }}
        </button>
      </form>
      <ul class="list-disc space-y-1 pl-5 text-sm text-ink-2 md:col-span-2">
        <li>{{ m.note1 }}</li>
        <li>{{ m.note2 }}</li>
        <li>{{ m.note3 }}</li>
      </ul>
    </section>

    <p v-if="error" class="error-text" role="alert" data-remote-error>{{ error }}</p>

    <!-- Menyiapkan / menunggu -->
    <section
      v-if="phase === 'starting' || phase === 'joining'"
      class="card text-center"
      role="status"
    >
      {{ m.connecting }}
    </section>

    <section v-if="phase === 'waiting'" class="card space-y-3 text-center" data-remote-waiting>
      <p class="font-semibold" role="status">{{ m.waitingTitle }}</p>
      <p class="text-sm text-ink-2">{{ m.waitingDesc }}</p>
      <button type="button" class="btn" @click="stop('left')">{{ m.cancel }}</button>
    </section>

    <!-- Pemilik: kode dan permintaan -->
    <section v-if="phase === 'hosting'" class="card space-y-4 text-center" data-remote-hosting>
      <p class="text-xs font-semibold tracking-wider text-ink-3 uppercase">{{ m.yourCode }}</p>
      <p class="font-mono text-4xl tracking-widest" data-remote-code>{{ showCode }}</p>
      <p class="text-sm text-ink-2">{{ m.codeHint }}</p>
      <div class="flex flex-wrap justify-center gap-2">
        <button type="button" class="btn" @click="copyCode">
          {{ codeCopied ? m.copied : m.copyCode }}
        </button>
        <button type="button" class="btn" @click="changeScreen">{{ m.changeScreen }}</button>
        <button type="button" class="btn btn-secondary" @click="stop('stopped')">
          {{ m.stopShare }}
        </button>
      </div>
    </section>

    <!-- Dialog persetujuan -->
    <div
      v-if="request && (phase === 'hosting' || phase === 'session')"
      class="space-y-3 rounded-md border-2 border-secang bg-paper p-4 dark:border-[#e98a98]"
      role="alertdialog"
      aria-labelledby="remote-request-title"
      data-remote-request
    >
      <p id="remote-request-title" class="font-display text-xl">
        {{ fill(m.requestTitle, { name: request }) }}
      </p>
      <p class="text-sm">{{ m.requestWarn }}</p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="btn btn-primary" data-remote-accept @click="accept">
          {{ m.accept }}
        </button>
        <button type="button" class="btn" data-remote-deny @click="deny">{{ m.deny }}</button>
      </div>
    </div>

    <!-- Sesi berjalan -->
    <section v-if="phase === 'session'" class="space-y-3" data-remote-session>
      <div
        v-if="role === 'host'"
        class="flex flex-wrap items-center gap-2 rounded-md bg-secang p-3 text-sm font-semibold text-white"
        role="status"
        data-remote-watched
      >
        <span class="flex-1">🔴 {{ fill(m.beingWatched, { name: viewerName }) }}</span>
        <button type="button" class="btn btn-secondary" data-remote-kick @click="kick">
          {{ m.disconnect }}
        </button>
        <button type="button" class="btn btn-secondary" @click="stop('stopped')">
          {{ m.stopShare }}
        </button>
      </div>

      <p v-if="conn !== 'connected'" class="text-sm text-ink-2" role="status">
        {{ conn === 'failed' ? m.connFailed : m.connecting }}
      </p>

      <div
        v-if="role === 'viewer'"
        ref="stageEl"
        class="relative overflow-auto rounded-md bg-black"
        :class="fit ? 'aspect-video' : 'max-h-[80vh]'"
        data-remote-stage
      >
        <video
          ref="videoEl"
          autoplay
          playsinline
          class="block"
          :class="fit ? 'size-full object-contain' : 'max-w-none'"
          data-remote-video
        ></video>
        <p
          v-if="!hasVideo"
          class="absolute inset-0 flex items-center justify-center text-sm text-white/80"
        >
          {{ m.connecting }}
        </p>
      </div>
      <audio ref="audioEl" autoplay class="hidden"></audio>

      <div class="flex flex-wrap gap-2">
        <button type="button" class="btn" :aria-pressed="micOn" data-remote-mic @click="toggleMic">
          {{ micOn ? `🎙 ${m.micOn}` : `🔇 ${m.micOff}` }}
        </button>
        <template v-if="role === 'viewer'">
          <button type="button" class="btn" :aria-pressed="!fit" @click="fit = !fit">
            {{ fit ? m.actualSize : m.fitSize }}
          </button>
          <button type="button" class="btn" @click="fullscreen">{{ m.fullscreen }}</button>
          <button type="button" class="btn btn-secondary" @click="stop('left')">
            {{ m.leave }}
          </button>
        </template>
        <button v-else type="button" class="btn" @click="changeScreen">
          {{ m.changeScreen }}
        </button>
      </div>

      <div class="grid gap-3 md:grid-cols-2">
        <!-- Chat -->
        <div class="card flex flex-col gap-2" data-remote-chat>
          <h3 class="font-semibold">{{ m.chat }}</h3>
          <div
            ref="chatEl"
            class="h-48 space-y-1 overflow-y-auto text-sm"
            aria-live="polite"
            data-remote-chat-log
          >
            <p v-if="!chat.length" class="text-ink-3">{{ m.chatEmpty }}</p>
            <p v-for="(c, i) in chat" :key="i" :class="c.me ? 'text-right' : ''">
              <span class="font-semibold">{{ c.me ? m.you : m.them }}:</span>
              {{ c.text }}
            </p>
          </div>
          <form class="flex gap-2" @submit.prevent="sendChat">
            <input
              v-model="chatInput"
              class="field min-w-0 flex-1"
              maxlength="1000"
              :placeholder="m.chatPlaceholder"
              :aria-label="m.chatPlaceholder"
              :disabled="!ready"
              data-remote-chat-input
            />
            <button type="submit" class="btn" :disabled="!ready || !chatInput.trim()">
              {{ m.send }}
            </button>
          </form>
        </div>

        <!-- File -->
        <div class="card space-y-2" data-remote-files>
          <h3 class="font-semibold">{{ m.files }}</h3>
          <p class="text-xs text-ink-3">{{ m.filesNote }}</p>
          <input
            ref="fileInput"
            type="file"
            multiple
            class="hidden"
            data-remote-file-input
            @change="pickFiles"
          />
          <button type="button" class="btn" :disabled="!ready" @click="fileInput?.click()">
            {{ m.sendFile }}
          </button>
          <ul class="space-y-1 text-sm">
            <li
              v-for="t in transfers"
              :key="t.key"
              class="flex items-center gap-2"
              data-remote-transfer
            >
              <span>{{ t.out ? '↑' : '↓' }}</span>
              <span class="min-w-0 flex-1 truncate">{{ t.name }}</span>
              <span class="text-xs text-ink-3">{{ sizeText(t.size) }}</span>
              <span v-if="t.status === 'sending'" class="text-xs">{{ percent(t) }}%</span>
              <span v-else-if="t.status === 'failed'" class="text-xs text-secang">{{
                m.fileFailed
              }}</span>
              <a
                v-else-if="t.url"
                :href="t.url"
                :download="t.name"
                class="btn px-2 py-1 text-xs"
                data-remote-download
                >{{ m.download }}</a
              >
              <span v-else class="text-xs">✓</span>
            </li>
          </ul>
        </div>
      </div>
      <p class="text-xs text-ink-3">{{ m.privacy }}</p>
    </section>

    <!-- Selesai -->
    <section
      v-if="phase === 'ended'"
      class="card space-y-3 text-center"
      data-remote-ended
      :data-reason="endReason"
    >
      <p>{{ reasonText }}</p>
      <ul v-if="transfers.some((t) => t.url)" class="space-y-1 text-sm">
        <li v-for="t in transfers.filter((x) => x.url)" :key="t.key">
          <a
            :href="t.url"
            :download="t.name"
            class="text-brand-700 underline dark:text-brand-300"
            >{{ fill(m.downloadFile, { name: t.name }) }}</a
          >
        </li>
      </ul>
      <button type="button" class="btn btn-primary" @click="restart">{{ m.again }}</button>
    </section>
  </div>
</template>
