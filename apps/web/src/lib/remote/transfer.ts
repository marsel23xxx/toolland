/**
 * Kirim file lewat WebRTC DataChannel (langsung antar-browser, tidak lewat server).
 *
 * Satu file dikirim pada satu waktu: pesan teks JSON `start`, lalu potongan biner berurutan,
 * lalu `end`. Channel bersifat ordered + reliable, jadi potongan pasti tiba berurutan.
 * Pengirim menahan diri bila antrean channel penuh (bufferedAmount) agar memori tidak membengkak.
 */

/** Ukuran potongan; 16 KB aman untuk semua browser. */
export const CHUNK = 16 * 1024;
/** Batas ukuran file (penerima menampung di memori sampai selesai). */
export const MAX_FILE = 1024 * 1024 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

/** Bagian RTCDataChannel yang dipakai (agar bisa diuji dengan channel palsu). */
export interface Channel {
  readonly readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string | ArrayBuffer): void;
  addEventListener(type: 'bufferedamountlow', fn: () => void): void;
  removeEventListener(type: 'bufferedamountlow', fn: () => void): void;
}

type Control =
  | { t: 'start'; id: number; name: string; size: number; mime: string }
  | { t: 'end'; id: number }
  | { t: 'cancel'; id: number };

export interface Progress {
  id: number;
  name: string;
  size: number;
  done: number;
}

/** Nama file aman: tanpa folder, karakter kontrol, atau karakter terlarang Windows. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base
    .replace(/[\p{Cc}<>:"|?*]/gu, '')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 200);
  return clean || 'file';
}

export class FileSender {
  private queue: { id: number; file: File }[] = [];
  private running = false;
  private nextId = 1;
  private cancelled = new Set<number>();

  constructor(
    private ch: Channel,
    private on: {
      progress: (p: Progress) => void;
      done: (id: number) => void;
      failed: (id: number) => void;
    },
  ) {}

  /** Masukkan file ke antrean; kembalikan ID-nya. */
  send(file: File): number {
    const id = this.nextId++;
    this.queue.push({ id, file });
    void this.pump();
    return id;
  }

  cancel(id: number) {
    this.cancelled.add(id);
  }

  private waitDrain(): Promise<void> {
    if (this.ch.bufferedAmount <= HIGH_WATER) return Promise.resolve();
    return new Promise((resolve) => {
      const fn = () => {
        this.ch.removeEventListener('bufferedamountlow', fn);
        resolve();
      };
      this.ch.bufferedAmountLowThreshold = LOW_WATER;
      this.ch.addEventListener('bufferedamountlow', fn);
    });
  }

  private control(m: Control) {
    this.ch.send(JSON.stringify(m));
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const { id, file } = this.queue.shift()!;
        const name = safeName(file.name);
        try {
          if (file.size > MAX_FILE || this.ch.readyState !== 'open') throw new Error('skip');
          this.control({ t: 'start', id, name, size: file.size, mime: file.type });
          for (let off = 0; off < file.size; off += CHUNK) {
            if (this.cancelled.has(id)) {
              this.control({ t: 'cancel', id });
              throw new Error('cancelled');
            }
            await this.waitDrain();
            if (this.ch.readyState !== 'open') throw new Error('closed');
            this.ch.send(await file.slice(off, off + CHUNK).arrayBuffer());
            this.on.progress({ id, name, size: file.size, done: Math.min(file.size, off + CHUNK) });
          }
          this.control({ t: 'end', id });
          this.on.done(id);
        } catch {
          this.on.failed(id);
        }
      }
    } finally {
      this.running = false;
    }
  }
}

export interface Received {
  id: number;
  name: string;
  blob: Blob;
}

export class FileReceiver {
  private current: {
    id: number;
    name: string;
    size: number;
    mime: string;
    parts: ArrayBuffer[];
    done: number;
  } | null = null;

  constructor(
    private on: {
      start: (p: Progress) => void;
      progress: (p: Progress) => void;
      file: (f: Received) => void;
      failed: (id: number) => void;
    },
  ) {}

  /** Pesan dari channel file (teks kontrol atau potongan biner). */
  message(data: string | ArrayBuffer) {
    if (typeof data === 'string') {
      let m: Control;
      try {
        m = JSON.parse(data) as Control;
      } catch {
        return;
      }
      if (m.t === 'start') {
        if (this.current) this.on.failed(this.current.id);
        const size = Number(m.size);
        if (!Number.isFinite(size) || size < 0 || size > MAX_FILE) {
          this.current = null;
          this.on.failed(m.id);
          return;
        }
        this.current = {
          id: m.id,
          name: safeName(String(m.name)),
          size,
          mime: typeof m.mime === 'string' ? m.mime.slice(0, 100) : '',
          parts: [],
          done: 0,
        };
        this.on.start(this.progress());
      } else if (this.current && m.id === this.current.id) {
        const c = this.current;
        this.current = null;
        if (m.t === 'end' && c.done === c.size) {
          this.on.file({
            id: c.id,
            name: c.name,
            blob: new Blob(c.parts, { type: c.mime || 'application/octet-stream' }),
          });
        } else this.on.failed(c.id);
      }
      return;
    }
    const c = this.current;
    if (!c) return;
    c.done += data.byteLength;
    if (c.done > c.size) {
      // Pengirim mengirim lebih banyak dari yang diumumkan: hentikan.
      this.current = null;
      this.on.failed(c.id);
      return;
    }
    c.parts.push(data);
    this.on.progress(this.progress());
  }

  /** Channel putus di tengah file. */
  abort() {
    if (this.current) this.on.failed(this.current.id);
    this.current = null;
  }

  private progress(): Progress {
    const c = this.current!;
    return { id: c.id, name: c.name, size: c.size, done: c.done };
  }
}
