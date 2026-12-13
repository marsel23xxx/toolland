/**
 * Koneksi WebRTC Remote Desktop antara pemilik layar (host) dan satu penonton (viewer).
 *
 * Host selalu yang membuat tawaran, jadi tidak ada tabrakan negosiasi. Urutan transceiver tetap:
 * video layar (host -> penonton), audio mikrofon dua arah, dan audio sistem/tab (host -> penonton).
 * Ganti layar dan nyala/mati mikrofon cukup replaceTrack tanpa negosiasi ulang.
 * Dua DataChannel ber-ID tetap (negotiated): "ctl" untuk chat, "file" untuk kirim file.
 */
import type { SignalData } from './signal';
import { FileReceiver, FileSender, type Progress, type Received } from './transfer';

export type Role = 'host' | 'viewer';
export type ConnState = 'connecting' | 'connected' | 'failed';

export interface PeerEvents {
  signal: (data: SignalData) => void;
  /** Penonton: stream layar (dan suara) dari host. Host: suara mikrofon penonton. */
  stream: (stream: MediaStream) => void;
  state: (s: ConnState) => void;
  /** Channel chat dan file siap dipakai. */
  ready: () => void;
  chat: (text: string) => void;
  incoming: {
    start: (p: Progress) => void;
    progress: (p: Progress) => void;
    file: (f: Received) => void;
    failed: (id: number) => void;
  };
  outgoing: {
    progress: (p: Progress) => void;
    done: (id: number) => void;
    failed: (id: number) => void;
  };
}

/** Bitrate video layar maksimal: teks tetap tajam di layar 1080p. */
export const SCREEN_BITRATE = 2_500_000;
const MAX_CHAT = 1000;

export class RemotePeer {
  readonly pc: RTCPeerConnection;
  private ctl: RTCDataChannel;
  private file: RTCDataChannel;
  private stream = new MediaStream();
  private sender: FileSender;
  private receiver: FileReceiver;
  private opened = 0;

  constructor(
    private role: Role,
    ice: RTCIceServer[],
    private on: PeerEvents,
  ) {
    const pc = new RTCPeerConnection({ iceServers: ice });
    this.pc = pc;
    this.ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
    this.file = pc.createDataChannel('file', { negotiated: true, id: 1 });
    this.file.binaryType = 'arraybuffer';
    this.sender = new FileSender(this.file, on.outgoing);
    this.receiver = new FileReceiver(on.incoming);

    for (const ch of [this.ctl, this.file]) {
      ch.onopen = () => {
        this.opened++;
        if (this.opened === 2) on.ready();
      };
    }
    this.ctl.onmessage = (e) => {
      try {
        const m = JSON.parse(String(e.data)) as { t: string; text?: unknown };
        if (m.t === 'chat' && typeof m.text === 'string' && m.text.trim())
          on.chat(m.text.slice(0, MAX_CHAT));
      } catch {
        // Pesan rusak diabaikan.
      }
    };
    this.file.onmessage = (e) => this.receiver.message(e.data as string | ArrayBuffer);
    this.file.onclose = () => this.receiver.abort();

    pc.ontrack = ({ track }) => {
      this.stream.addTrack(track);
      on.stream(this.stream);
    };
    pc.onicecandidate = ({ candidate }) =>
      on.signal({ candidate: candidate ? candidate.toJSON() : null });
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') on.state('connected');
      else if (s === 'failed') {
        on.state('failed');
        // Hanya host yang menawar ulang; penonton menjawab tawaran barunya.
        if (role === 'host') pc.restartIce();
      } else if (s === 'new' || s === 'connecting') on.state('connecting');
    };
    if (role === 'host') {
      pc.onnegotiationneeded = async () => {
        try {
          await pc.setLocalDescription();
          if (pc.localDescription) on.signal({ description: pc.localDescription.toJSON() });
        } catch {
          // Dicoba lagi pada negosiasi berikutnya.
        }
      };
    }
    on.state('connecting');
  }

  /** Host: mulai mengirim layar (dan audio sistem/tab bila ada). */
  startHost(screen: MediaStreamTrack, systemAudio: MediaStreamTrack | null) {
    screen.contentHint = 'detail';
    this.pc.addTransceiver(screen, {
      direction: 'sendonly',
      sendEncodings: [{ maxBitrate: SCREEN_BITRATE }],
    });
    this.pc.addTransceiver('audio', { direction: 'sendrecv' });
    this.pc.addTransceiver(systemAudio ?? 'audio', { direction: 'sendonly' });
  }

  private micTransceiver() {
    return this.pc.getTransceivers().filter((t) => t.receiver.track.kind === 'audio')[0];
  }

  /** Ganti layar yang dibagikan (host). */
  async setScreen(track: MediaStreamTrack) {
    track.contentHint = 'detail';
    const t = this.pc.getTransceivers().find((x) => x.receiver.track.kind === 'video');
    await t?.sender.replaceTrack(track);
  }

  private mic: MediaStreamTrack | null = null;

  /** Nyalakan/matikan mikrofon (null = mati). */
  async setMic(track: MediaStreamTrack | null) {
    this.mic = track;
    await this.micTransceiver()
      ?.sender.replaceTrack(track)
      .catch(() => undefined);
  }

  async signal(data: SignalData) {
    try {
      if ('description' in data) {
        const d = data.description;
        if (this.role === 'host' && d.type === 'offer') return;
        await this.pc.setRemoteDescription(d);
        if (d.type === 'offer') {
          // Penonton ikut mengirim suara mikrofon di transceiver audio pertama.
          const mic = this.micTransceiver();
          if (mic) {
            mic.direction = 'sendrecv';
            await mic.sender.replaceTrack(this.mic).catch(() => undefined);
          }
          await this.pc.setLocalDescription();
          if (this.pc.localDescription)
            this.on.signal({ description: this.pc.localDescription.toJSON() });
        }
      } else if (data.candidate) {
        await this.pc.addIceCandidate(data.candidate);
      }
    } catch {
      // Pesan tidak berurutan dilewati; ICE berikutnya memperbaikinya.
    }
  }

  chat(text: string): boolean {
    const t = text.trim().slice(0, MAX_CHAT);
    if (!t || this.ctl.readyState !== 'open') return false;
    this.ctl.send(JSON.stringify({ t: 'chat', text: t }));
    return true;
  }

  sendFile(file: File): number {
    return this.sender.send(file);
  }

  cancelFile(id: number) {
    this.sender.cancel(id);
  }

  close() {
    this.receiver.abort();
    this.pc.close();
  }
}
