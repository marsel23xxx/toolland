# Roadmap: Remote Desktop (menu Developer)

Tool untuk melihat dan (nanti) mengendalikan layar komputer orang lain dari browser, untuk
bantuan teknis jarak jauh. Halaman `/tools/remote-desktop` (EN `/en/tools/remote-desktop`).

Keputusan pengguna (2026-12-13):

- Dibangun bertahap: mulai dari versi 100% web (lihat layar, suara, chat, kirim file), lalu
  kendali mouse/keyboard lewat aplikasi kecil (agent) di tahap berikutnya.
- TURN dipasang sendiri di VPS (coturn).
- Nama tool: **Remote Desktop**. Jangan memakai nama atau logo TeamViewer, AnyDesk, dan
  sejenisnya sebagai merek.
- Pengguna selalu diberi peringatan penipuan, dan ada penafian bahwa penipuan oleh pengguna
  bukan tanggung jawab pemilik situs.

## Batasan teknis

Halaman web **bisa melihat** layar (getDisplayMedia, atas izin pemilik layar) tetapi **tidak bisa
menggerakkan mouse atau mengetik** di komputer lain; browser sengaja memblokirnya. Kendali penuh
hanya mungkin dengan aplikasi yang dipasang di komputer yang dikendalikan (tahap 3).

## Prinsip keamanan

- Pemilik layar selalu memulai sesi sendiri dan **menyetujui** setiap orang yang ingin melihat.
- Satu penonton per sesi. Kode sesi 9 digit acak, hanya berlaku selama pemilik membuka halaman.
- Banner "layar kamu sedang dilihat oleh …" selalu tampil, dengan tombol putus satu klik.
- Tidak ada akses tanpa pengawasan (unattended access) di tahap mana pun.
- Server hanya signaling: video, suara, chat, dan file berjalan peer-to-peer (atau lewat TURN,
  terenkripsi DTLS-SRTP; TURN tidak bisa membaca isinya). Tidak ada yang direkam atau disimpan.
- Peringatan penipuan wajib dibaca dan dicentang sebelum berbagi layar dan sebelum menerima
  penonton.
- Penafian tanggung jawab di halaman tool. Catatan: penafian membantu, tetapi tidak menghapus
  semua kewajiban hukum; bila perlu kepastian, minta pendapat ahli hukum.

## Tahap 1: berbagi layar 100% web

- Signaling baru di API Rust: `/api/tools/v1/remote` (WebSocket), sesi di memori, kode 9 digit,
  persetujuan pemilik, batas percobaan kode salah per IP (anti tebak kode).
- Pemilik layar: pilih layar/jendela/tab, dapat kode, terima/tolak penonton, banner sedang
  dilihat, berhenti kapan saja.
- Penonton: masukkan kode, menunggu persetujuan, lihat layar (layar penuh, zoom pas/asli).
- Suara dua arah opsional (mikrofon), chat, kirim file dua arah lewat WebRTC DataChannel
  (tidak lewat server).
- Peringatan penipuan dan penafian di halaman dan dialog persetujuan.
- Nginx host: tambah `location` untuk `/api/tools/v1/remote` (salin manual ke VPS).

## Tahap 2: TURN sendiri (coturn)

Tanpa TURN, sebagian koneksi (terutama internet seluler dengan CGNAT) gagal tersambung. TURN
juga dipakai Rapat Online.

- coturn di docker-compose, kredensial sementara (TURN REST API: HMAC dari secret bersama,
  berlaku beberapa jam) dibuat API dan dikirim lewat signaling.
- Wajib: tolak relay ke IP privat/lokal (`denied-peer-ip`) agar TURN tidak bisa dipakai masuk
  ke jaringan Docker atau project lain di VPS; batasi bandwidth dan jumlah alokasi per user.
- Port: 3478 UDP/TCP, 5349 TLS, dan rentang relay UDP (misalnya 49160–49200) dibuka di ufw.

**Risiko yang harus disadari:** TURN memakai UDP sehingga tidak bisa lewat proxy Cloudflare
(kecuali Cloudflare Spectrum berbayar). Subdomain TURN (misalnya `turn.julian-marcell.com`)
harus "DNS only" dan **IP VPS menjadi terlihat publik**. Situs dan API tetap terlindungi
Authenticated Origin Pulls, tetapi VPS (yang dipakai bersama project lain) bisa menjadi sasaran
DDoS langsung. Alternatif bila risiko ini tidak diterima: VPS kecil terpisah khusus TURN.

## Tahap 3: kendali mouse dan keyboard (agent)

- Aplikasi kecil buatan sendiri (Rust) untuk Windows, macOS, dan Linux: menangkap layar,
  menerima input dari penonton lewat WebRTC DataChannel, menyuntikkan mouse/keyboard.
- Penonton tetap memakai website; pemilik menjalankan agent dan memberi kode.
- Pekerjaan tambahan: code signing (Windows dan Apple, berbayar per tahun), izin Accessibility
  dan Screen Recording di macOS, rilis dan pembaruan aplikasi.
- Diputuskan setelah tahap 1–2 berjalan dan terlihat kebutuhannya.
