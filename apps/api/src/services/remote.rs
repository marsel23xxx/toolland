//! Remote Desktop: server signaling WebRTC untuk satu pemilik layar dan satu penonton.
//!
//! Layar, suara, chat, dan file tidak lewat server ini (peer-to-peer lewat WebRTC); server hanya
//! mempertemukan keduanya dan meneruskan pesan SDP/ICE. Semua sesi ada di memori.
//!
//! Alur:
//! 1. Pemilik layar mengirim `host` dan menerima kode 9 digit.
//! 2. Penonton mengirim `join {code, name}`, lalu menunggu.
//! 3. Pemilik menerima permintaan (`request`) dan memilih `accept` atau `deny`.
//! 4. Setelah diterima, `signal` diteruskan di antara keduanya.
//!
//! Pengaman: satu penonton per sesi, permintaan kedaluwarsa bila tidak dijawab, dan percobaan
//! kode salah dibatasi per IP agar kode tidak bisa ditebak beruntun.

use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::Value;

use super::meet::{Out, Tx, clean_name};

/// Umur maksimal sesi.
pub const MAX_SESSION_AGE: Duration = Duration::from_secs(12 * 3600);
/// Permintaan penonton yang tidak dijawab pemilik dibatalkan setelah ini.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
/// Kode salah maksimal per IP dalam satu jendela waktu.
pub const MAX_FAILS: u32 = 10;
pub const FAIL_WINDOW: Duration = Duration::from_secs(600);

/// Pesan dari klien.
#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum In {
    /// Mulai sesi sebagai pemilik layar.
    Host,
    /// Minta melihat layar dengan kode.
    Join {
        code: String,
        name: String,
    },
    /// Pemilik menerima penonton yang meminta.
    Accept,
    /// Pemilik menolak penonton yang meminta.
    Deny,
    /// Pemilik memutus penonton yang sedang melihat.
    Kick,
    /// SDP/ICE untuk lawan bicara.
    Signal {
        data: Value,
    },
    Ping,
}

/// Peran koneksi setelah pesan pertama.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Role {
    Host(String),
    Viewer(String),
}

struct Conn {
    id: u64,
    tx: Tx,
}

struct Viewer {
    conn: Conn,
    accepted: bool,
    since: Instant,
}

struct Session {
    host: Conn,
    viewer: Option<Viewer>,
    created: Instant,
}

fn send(tx: &Tx, msg: &str) {
    let _ = tx.try_send(Out::Text(msg.to_owned()));
}

fn close(tx: &Tx, why: &'static str) {
    let _ = tx.try_send(Out::Close(why));
}

/// Kode 9 digit seperti "482 915 306" (tanpa spasi saat dikirim).
pub fn valid_code(code: &str) -> bool {
    code.len() == 9 && code.bytes().all(|b| b.is_ascii_digit())
}

pub struct Remote {
    sessions: Mutex<HashMap<String, Session>>,
    next_id: AtomicU64,
    max_sessions: usize,
    ice: Value,
    per_ip: Mutex<HashMap<IpAddr, usize>>,
    max_per_ip: usize,
    fails: Mutex<HashMap<IpAddr, (u32, Instant)>>,
}

impl Remote {
    pub fn new(max_sessions: usize, max_per_ip: usize, ice: Value) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            max_sessions,
            ice,
            per_ip: Mutex::new(HashMap::new()),
            max_per_ip,
            fails: Mutex::new(HashMap::new()),
        }
    }

    /// Catat koneksi baru dari satu IP; false bila sudah terlalu banyak.
    pub fn connect(&self, ip: IpAddr) -> bool {
        let mut map = self.per_ip.lock().unwrap();
        let n = map.entry(ip).or_insert(0);
        if *n >= self.max_per_ip {
            return false;
        }
        *n += 1;
        true
    }

    pub fn disconnect(&self, ip: IpAddr) {
        let mut map = self.per_ip.lock().unwrap();
        if let Some(n) = map.get_mut(&ip) {
            *n -= 1;
            if *n == 0 {
                map.remove(&ip);
            }
        }
    }

    pub fn new_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn session_count(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    /// Mulai sesi baru sebagai pemilik layar. Mengirim `{t: "code"}` ke pemilik.
    pub fn host(&self, id: u64, tx: Tx) -> Result<String, &'static str> {
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.len() >= self.max_sessions {
            return Err("busy");
        }
        let code = loop {
            let n = uuid::Uuid::new_v4().as_u128() % 1_000_000_000;
            let c = format!("{n:09}");
            if !sessions.contains_key(&c) {
                break c;
            }
        };
        send(
            &tx,
            &serde_json::json!({"t": "code", "code": code, "ice": self.ice}).to_string(),
        );
        sessions.insert(
            code.clone(),
            Session {
                host: Conn { id, tx },
                viewer: None,
                created: Instant::now(),
            },
        );
        Ok(code)
    }

    /// Terlalu banyak kode salah dari IP ini?
    fn blocked(&self, ip: IpAddr) -> bool {
        let fails = self.fails.lock().unwrap();
        fails
            .get(&ip)
            .is_some_and(|(n, since)| *n >= MAX_FAILS && since.elapsed() < FAIL_WINDOW)
    }

    fn record_fail(&self, ip: IpAddr) {
        let mut fails = self.fails.lock().unwrap();
        let e = fails.entry(ip).or_insert((0, Instant::now()));
        if e.1.elapsed() >= FAIL_WINDOW {
            *e = (0, Instant::now());
        }
        e.0 += 1;
    }

    /// Penonton meminta melihat layar. Mengirim `waiting` ke penonton dan `request` ke pemilik.
    pub fn join(
        &self,
        code: &str,
        id: u64,
        name: &str,
        tx: Tx,
        ip: IpAddr,
    ) -> Result<(), &'static str> {
        if self.blocked(ip) {
            return Err("rate");
        }
        let Some(name) = clean_name(name) else {
            return Err("invalid");
        };
        let mut sessions = self.sessions.lock().unwrap();
        let Some(s) = sessions.get_mut(code).filter(|_| valid_code(code)) else {
            drop(sessions);
            self.record_fail(ip);
            return Err("not-found");
        };
        if s.viewer.is_some() {
            return Err("busy");
        }
        send(
            &s.host.tx,
            &serde_json::json!({"t": "request", "name": name}).to_string(),
        );
        send(&tx, r#"{"t":"waiting"}"#);
        s.viewer = Some(Viewer {
            conn: Conn { id, tx },
            accepted: false,
            since: Instant::now(),
        });
        Ok(())
    }

    /// Pesan dari pemilik atau penonton yang sudah punya peran.
    pub fn handle(&self, role: &Role, from: u64, msg: In) {
        let mut sessions = self.sessions.lock().unwrap();
        match role {
            Role::Host(code) => {
                let Some(s) = sessions.get_mut(code).filter(|s| s.host.id == from) else {
                    return;
                };
                match msg {
                    In::Accept => {
                        if let Some(v) = s.viewer.as_mut().filter(|v| !v.accepted) {
                            v.accepted = true;
                            send(
                                &v.conn.tx,
                                &serde_json::json!({"t": "accepted", "ice": self.ice}).to_string(),
                            );
                            send(&s.host.tx, r#"{"t":"viewer-joined"}"#);
                        }
                    }
                    In::Deny => {
                        if let Some(v) = s.viewer.take_if(|v| !v.accepted) {
                            close(&v.conn.tx, "denied");
                        }
                    }
                    In::Kick => {
                        if let Some(v) = s.viewer.take() {
                            close(&v.conn.tx, "ended");
                            send(&s.host.tx, r#"{"t":"viewer-left"}"#);
                        }
                    }
                    In::Signal { data } => {
                        if let Some(v) = s.viewer.as_ref().filter(|v| v.accepted) {
                            let m = serde_json::json!({"t": "signal", "data": data});
                            send(&v.conn.tx, &m.to_string());
                        }
                    }
                    _ => {}
                }
            }
            Role::Viewer(code) => {
                let Some(s) = sessions.get_mut(code) else {
                    return;
                };
                // Penonton yang belum diterima tidak boleh mengirim apa pun ke pemilik.
                if !s
                    .viewer
                    .as_ref()
                    .is_some_and(|v| v.conn.id == from && v.accepted)
                {
                    return;
                }
                if let In::Signal { data } = msg {
                    let m = serde_json::json!({"t": "signal", "data": data});
                    send(&s.host.tx, &m.to_string());
                }
            }
        }
    }

    /// Koneksi putus atau keluar.
    pub fn leave(&self, role: &Role, id: u64) {
        let mut sessions = self.sessions.lock().unwrap();
        match role {
            Role::Host(code) => {
                if sessions.get(code).is_some_and(|s| s.host.id == id)
                    && let Some(s) = sessions.remove(code)
                    && let Some(v) = s.viewer
                {
                    close(&v.conn.tx, "ended");
                }
            }
            Role::Viewer(code) => {
                if let Some(s) = sessions.get_mut(code)
                    && s.viewer.as_ref().is_some_and(|v| v.conn.id == id)
                {
                    s.viewer = None;
                    send(&s.host.tx, r#"{"t":"viewer-left"}"#);
                }
            }
        }
    }

    /// Bersihkan sesi kedaluwarsa, permintaan yang tidak dijawab, dan catatan kode salah lama.
    pub fn sweep(&self) {
        let mut sessions = self.sessions.lock().unwrap();
        sessions.retain(|_, s| {
            if s.created.elapsed() >= MAX_SESSION_AGE {
                close(&s.host.tx, "expired");
                if let Some(v) = &s.viewer {
                    close(&v.conn.tx, "expired");
                }
                return false;
            }
            if let Some(v) = s
                .viewer
                .take_if(|v| !v.accepted && v.since.elapsed() >= REQUEST_TIMEOUT)
            {
                close(&v.conn.tx, "timeout");
                send(&s.host.tx, r#"{"t":"viewer-left"}"#);
            }
            true
        });
        drop(sessions);
        self.fails
            .lock()
            .unwrap()
            .retain(|_, (_, since)| since.elapsed() < FAIL_WINDOW);
    }
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use tokio::sync::mpsc;

    use super::*;

    fn conn(r: &Remote) -> (u64, Tx, mpsc::Receiver<Out>) {
        let (tx, rx) = mpsc::channel(32);
        (r.new_id(), tx, rx)
    }

    fn drain(rx: &mut mpsc::Receiver<Out>) -> Vec<String> {
        let mut out = Vec::new();
        while let Ok(m) = rx.try_recv() {
            out.push(match m {
                Out::Text(s) => {
                    let v: Value = serde_json::from_str(&s).unwrap();
                    v["t"].as_str().unwrap().to_owned()
                }
                Out::Close(r) => format!("close:{r}"),
            });
        }
        out
    }

    const IP: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));

    #[test]
    fn alur_lengkap_minta_terima_signal_putus() {
        let r = Remote::new(10, 4, serde_json::json!([]));
        let (h, htx, mut hrx) = conn(&r);
        let code = r.host(h, htx).unwrap();
        assert!(valid_code(&code));
        assert_eq!(drain(&mut hrx), ["code"]);

        let (v, vtx, mut vrx) = conn(&r);
        r.join(&code, v, "Budi", vtx, IP).unwrap();
        assert_eq!(drain(&mut vrx), ["waiting"]);
        assert_eq!(drain(&mut hrx), ["request"]);

        let host = Role::Host(code.clone());
        let viewer = Role::Viewer(code.clone());
        // Sebelum diterima, signal penonton diabaikan.
        r.handle(&viewer, v, In::Signal { data: Value::Null });
        assert!(drain(&mut hrx).is_empty());

        r.handle(&host, h, In::Accept);
        assert_eq!(drain(&mut vrx), ["accepted"]);
        assert_eq!(drain(&mut hrx), ["viewer-joined"]);

        r.handle(&viewer, v, In::Signal { data: Value::Null });
        assert_eq!(drain(&mut hrx), ["signal"]);
        r.handle(&host, h, In::Signal { data: Value::Null });
        assert_eq!(drain(&mut vrx), ["signal"]);

        r.handle(&host, h, In::Kick);
        assert_eq!(drain(&mut vrx), ["close:ended"]);
        assert_eq!(drain(&mut hrx), ["viewer-left"]);

        r.leave(&host, h);
        assert_eq!(r.session_count(), 0);
    }

    #[test]
    fn satu_penonton_dan_penolakan() {
        let r = Remote::new(10, 4, Value::Null);
        let (h, htx, _hrx) = conn(&r);
        let code = r.host(h, htx).unwrap();
        let (v1, tx1, mut rx1) = conn(&r);
        let (v2, tx2, _rx2) = conn(&r);
        r.join(&code, v1, "Ana", tx1, IP).unwrap();
        assert_eq!(r.join(&code, v2, "Budi", tx2, IP), Err("busy"));
        r.handle(&Role::Host(code.clone()), h, In::Deny);
        assert_eq!(drain(&mut rx1), ["waiting", "close:denied"]);
        // Setelah ditolak, orang lain boleh meminta.
        let (v3, tx3, _rx3) = conn(&r);
        assert!(r.join(&code, v3, "Cici", tx3, IP).is_ok());
    }

    #[test]
    fn pemilik_pergi_penonton_diputus() {
        let r = Remote::new(10, 4, Value::Null);
        let (h, htx, _hrx) = conn(&r);
        let code = r.host(h, htx).unwrap();
        let (v, vtx, mut vrx) = conn(&r);
        r.join(&code, v, "Ana", vtx, IP).unwrap();
        r.leave(&Role::Host(code), h);
        assert_eq!(drain(&mut vrx), ["waiting", "close:ended"]);
    }

    #[test]
    fn kode_salah_dibatasi_per_ip() {
        let r = Remote::new(10, 4, Value::Null);
        let (h, htx, _hrx) = conn(&r);
        let code = r.host(h, htx).unwrap();
        let wrong = if code == "000000000" {
            "000000001"
        } else {
            "000000000"
        };
        for _ in 0..MAX_FAILS {
            let (v, tx, _rx) = conn(&r);
            assert_eq!(r.join(wrong, v, "x", tx, IP), Err("not-found"));
        }
        // Kode benar pun ditolak sampai jendela waktu habis.
        let (v, tx, _rx) = conn(&r);
        assert_eq!(r.join(&code, v, "x", tx, IP), Err("rate"));
        let other = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));
        let (v, tx, _rx) = conn(&r);
        assert!(r.join(&code, v, "x", tx, other).is_ok());
    }

    #[test]
    fn batas_sesi_dan_kode_unik() {
        let r = Remote::new(3, 4, Value::Null);
        let mut codes = std::collections::HashSet::new();
        for _ in 0..3 {
            let (h, tx, _rx) = conn(&r);
            codes.insert(r.host(h, tx).unwrap());
        }
        assert_eq!(codes.len(), 3);
        let (h, tx, _rx) = conn(&r);
        assert_eq!(r.host(h, tx), Err("busy"));
    }
}
