//! GET /api/tools/v1/remote (WebSocket): signaling Remote Desktop. Lihat services/remote.rs.
//!
//! Loop per koneksi sama seperti Rapat Video (routes/meet.rs): pesan pertama menentukan peran
//! (pemilik layar atau penonton), ping tiap 25 detik, batas pesan per detik, dan koneksi ditutup
//! bila diam terlalu lama.

use std::time::{Duration, Instant};

use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{Extensions, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use tokio::sync::mpsc;

use super::meet::{
    HELLO_TIMEOUT, IDLE_TIMEOUT, MAX_MESSAGE, MAX_PER_SECOND, PING_EVERY, client_ip, close,
    origin_ok,
};
use crate::{
    services::{
        meet::Out,
        remote::{In, Role, valid_code},
    },
    state::AppState,
};

pub async fn handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    ext: Extensions,
    ws: WebSocketUpgrade,
) -> Response {
    super::record("remote", 101, Instant::now());
    if !origin_ok(&headers, &state.cfg.meet_origins) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let ip = client_ip(&headers, &ext);
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| run(socket, state, ip))
}

async fn run(mut socket: WebSocket, state: AppState, ip: std::net::IpAddr) {
    let remote = state.remote.clone();
    if !remote.connect(ip) {
        close(&mut socket, "too-many").await;
        return;
    }
    let id = remote.new_id();
    let (tx, mut rx) = mpsc::channel::<Out>(256);
    let mut role: Option<Role> = None;
    let started = Instant::now();
    let mut last_seen = Instant::now();
    let mut window = Instant::now();
    let mut count = 0u32;
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut check = tokio::time::interval(Duration::from_secs(5));

    let reason: &'static str = loop {
        tokio::select! {
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { break "" };
                last_seen = Instant::now();
                let text = match msg {
                    Message::Text(t) => t,
                    Message::Close(_) => break "",
                    _ => continue,
                };
                if window.elapsed() >= Duration::from_secs(1) {
                    window = Instant::now();
                    count = 0;
                }
                count += 1;
                if count > MAX_PER_SECOND {
                    break "rate";
                }
                let Ok(parsed) = serde_json::from_str::<In>(text.as_str()) else {
                    continue;
                };
                match (&role, parsed) {
                    (None, In::Host) => match remote.host(id, tx.clone()) {
                        Ok(code) => role = Some(Role::Host(code)),
                        Err(why) => break why,
                    },
                    (None, In::Join { code, name }) => {
                        if !valid_code(&code) {
                            break "invalid";
                        }
                        match remote.join(&code, id, &name, tx.clone(), ip) {
                            Ok(()) => role = Some(Role::Viewer(code)),
                            Err(why) => break why,
                        }
                    }
                    (None, _) => break "invalid",
                    (Some(_), In::Ping) => {
                        if socket.send(Message::Text(r#"{"t":"pong"}"#.into())).await.is_err() {
                            break "";
                        }
                    }
                    (Some(r), other) => remote.handle(r, id, other),
                }
            }
            out = rx.recv() => {
                match out {
                    Some(Out::Text(t)) => {
                        if socket.send(Message::Text(t.into())).await.is_err() {
                            break "";
                        }
                    }
                    Some(Out::Close(why)) => break why,
                    None => break "",
                }
            }
            _ = ping.tick() => {
                if socket.send(Message::Ping(Default::default())).await.is_err() {
                    break "";
                }
            }
            _ = check.tick() => {
                if role.is_none() && started.elapsed() > HELLO_TIMEOUT {
                    break "timeout";
                }
                if last_seen.elapsed() > IDLE_TIMEOUT {
                    break "idle";
                }
            }
        }
    };

    if let Some(r) = &role {
        remote.leave(r, id);
    }
    remote.disconnect(ip);
    if !reason.is_empty() {
        close(&mut socket, reason).await;
    }
}
