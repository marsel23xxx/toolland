/**
 * Klien signaling Remote Desktop (WebSocket ke /api/tools/v1/remote). Server hanya
 * mempertemukan pemilik layar dan penonton lalu meneruskan SDP/ICE; layar, suara, chat, dan file
 * berjalan peer-to-peer. Lihat apps/api/src/services/remote.rs.
 */

/** Pesan dari server. */
export type IceServers = RTCIceServer[];

export type ServerMsg =
  | { t: 'code'; code: string; ice: RTCIceServer[] }
  | { t: 'request'; name: string }
  | { t: 'waiting' }
  | { t: 'accepted'; ice: RTCIceServer[] }
  | { t: 'viewer-joined' }
  | { t: 'viewer-left' }
  | { t: 'signal'; data: SignalData }
  | { t: 'pong' };

export type SignalData =
  { description: RTCSessionDescriptionInit } | { candidate: RTCIceCandidateInit | null };

/** Pesan ke server. */
export type ClientMsg =
  | { t: 'host' }
  | { t: 'join'; code: string; name: string }
  | { t: 'accept' | 'deny' | 'kick' | 'ping' }
  | { t: 'signal'; data: SignalData };

/**
 * Alasan koneksi ditutup: dari server (denied, ended, not-found, busy, rate, timeout, expired,
 * too-many, invalid, idle) atau "network" bila putus sendiri.
 */
export type CloseReason = string;

/** Kode 9 digit, ditampilkan "482 915 306". */
export function formatCode(code: string): string {
  return code.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3');
}

/** Ambil 9 digit dari teks yang diketik/ditempel ("482-915-306", "482 915 306"). */
export function parseCode(input: string): string | null {
  const digits = input.replace(/[\s.-]/g, '');
  return /^\d{9}$/.test(digits) ? digits : null;
}

export class RemoteSignal {
  private ws: WebSocket;
  private ping: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(
    url: string,
    first: ClientMsg,
    private onMessage: (m: ServerMsg) => void,
    private onClose: (reason: CloseReason) => void,
  ) {
    this.ws = new WebSocket(url);
    this.ws.onopen = () => {
      this.send(first);
      this.ping = setInterval(() => this.send({ t: 'ping' }), 20_000);
    };
    this.ws.onmessage = (e) => {
      try {
        this.onMessage(JSON.parse(String(e.data)) as ServerMsg);
      } catch {
        // Pesan rusak diabaikan.
      }
    };
    this.ws.onclose = (e) => {
      clearInterval(this.ping);
      if (this.closed) return;
      this.closed = true;
      this.onClose(e.code === 4000 && e.reason ? e.reason : 'network');
    };
  }

  send(m: ClientMsg) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Keluar atas kemauan sendiri (tanpa memanggil onClose). */
  close() {
    this.closed = true;
    clearInterval(this.ping);
    this.ws.close(1000);
  }
}

/** URL WebSocket signaling di domain yang sama dengan halaman. */
export function remoteUrl(loc: Location = location): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/api/tools/v1/remote`;
}
