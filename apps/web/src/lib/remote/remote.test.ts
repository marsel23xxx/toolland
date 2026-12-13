import { describe, expect, it } from 'vitest';
import { formatCode, parseCode } from './signal';
import {
  type Channel,
  CHUNK,
  FileReceiver,
  FileSender,
  MAX_FILE,
  type Received,
  safeName,
} from './transfer';

describe('kode sesi', () => {
  it('format dan parse 9 digit', () => {
    expect(formatCode('482915306')).toBe('482 915 306');
    expect(parseCode(' 482 915 306 ')).toBe('482915306');
    expect(parseCode('482-915-306')).toBe('482915306');
    expect(parseCode('48291530')).toBeNull();
    expect(parseCode('48291530x')).toBeNull();
  });
});

describe('safeName', () => {
  it('membuang folder, karakter kontrol, dan karakter terlarang', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('C:\\Users\\a\\laporan.pdf')).toBe('laporan.pdf');
    expect(safeName('a<b>:c"|?*.txt')).toBe('abc.txt');
    expect(safeName('nama\u0000\u001f.txt')).toBe('nama.txt');
    expect(safeName('...')).toBe('file');
    expect(safeName('x'.repeat(300))).toHaveLength(200);
  });
});

/** Channel palsu: send langsung diteruskan ke penerima. */
function pair() {
  const received: Received[] = [];
  const failed: number[] = [];
  const receiver = new FileReceiver({
    start: () => {},
    progress: () => {},
    file: (f) => received.push(f),
    failed: (id) => failed.push(id),
  });
  const ch: Channel = {
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: (d) => receiver.message(typeof d === 'string' ? d : d.slice(0)),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const done: number[] = [];
  const sendFailed: number[] = [];
  const sender = new FileSender(ch, {
    progress: () => {},
    done: (id) => done.push(id),
    failed: (id) => sendFailed.push(id),
  });
  return { sender, receiver, received, failed, done, sendFailed };
}

const until = async (fn: () => boolean) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe('kirim file lewat channel', () => {
  it('file beberapa potongan tiba utuh dan berurutan', async () => {
    const p = pair();
    const bytes = new Uint8Array(CHUNK * 3 + 123).map((_, i) => i % 251);
    p.sender.send(new File([bytes], '../rahasia/data.bin', { type: 'application/x-test' }));
    p.sender.send(new File(['halo'], 'catatan.txt', { type: 'text/plain' }));
    await until(() => p.done.length === 2);
    expect(p.received.map((r) => r.name)).toEqual(['data.bin', 'catatan.txt']);
    expect(new Uint8Array(await p.received[0].blob.arrayBuffer())).toEqual(bytes);
    expect(p.received[0].blob.type).toBe('application/x-test');
    expect(await p.received[1].blob.text()).toBe('halo');
    expect(p.failed).toEqual([]);
  });

  it('file kosong tetap terkirim', async () => {
    const p = pair();
    p.sender.send(new File([], 'kosong.txt'));
    await until(() => p.done.length === 1);
    expect(p.received[0].blob.size).toBe(0);
  });

  it('penerima menolak ukuran palsu dan data berlebih', () => {
    const p = pair();
    p.receiver.message(
      JSON.stringify({ t: 'start', id: 1, name: 'a', size: MAX_FILE + 1, mime: '' }),
    );
    expect(p.failed).toEqual([1]);
    p.receiver.message(JSON.stringify({ t: 'start', id: 2, name: 'b', size: 3, mime: '' }));
    p.receiver.message(new Uint8Array(5).buffer);
    expect(p.failed).toEqual([1, 2]);
    // Selesai sebelum semua byte tiba = gagal.
    p.receiver.message(JSON.stringify({ t: 'start', id: 3, name: 'c', size: 10, mime: '' }));
    p.receiver.message(new Uint8Array(4).buffer);
    p.receiver.message(JSON.stringify({ t: 'end', id: 3 }));
    expect(p.failed).toEqual([1, 2, 3]);
    expect(p.received).toEqual([]);
  });

  it('putus di tengah file dilaporkan gagal', () => {
    const p = pair();
    p.receiver.message(JSON.stringify({ t: 'start', id: 7, name: 'x', size: 10, mime: '' }));
    p.receiver.abort();
    expect(p.failed).toEqual([7]);
  });
});
