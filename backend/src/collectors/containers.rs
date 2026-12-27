use crate::auth::{ApiErr, ApiResult};
use crate::models::*;
use crate::state::AppState;
use crate::util;
use futures_util::future::join_all;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::Semaphore;

pub const RUNTIMES_CACHE_TTL: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const VERSION_TIMEOUT: Duration = Duration::from_secs(3);
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(30);
const PULL_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_BUFFERED_BODY: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct RuntimeCandidate {
    pub id: String,
    pub engine: String,
    pub scope: String,
    pub owner: String,
    pub uid: Option<u32>,
    pub socket: String,
}

pub fn discover_candidates() -> Vec<RuntimeCandidate> {
    let mut out = Vec::new();
    let mut push = |id: &str, engine: &str, scope: &str, owner: &str, uid: Option<u32>, socket: &str| {
        if Path::new(socket).exists() && !out.iter().any(|r: &RuntimeCandidate| r.socket == socket) {
            out.push(RuntimeCandidate {
                id: id.into(),
                engine: engine.into(),
                scope: scope.into(),
                owner: owner.into(),
                uid,
                socket: socket.into(),
            });
        }
    };
    // Env overrides first (DOCKER_HOST / PODMAN_HOST unix://...)
    for (var, engine) in [("DOCKER_HOST", "docker"), ("PODMAN_HOST", "podman")] {
        if let Ok(v) = std::env::var(var) {
            if let Some(sock) = v.strip_prefix("unix://") {
                push(&format!("{engine}-env"), engine, "system", "root", Some(0), sock);
            }
        }
    }
    push("docker-system", "docker", "system", "root", Some(0), "/var/run/docker.sock");
    push("podman-system", "podman", "system", "root", Some(0), "/run/podman/podman.sock");
    let passwd = util::parse_passwd();
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        let me = util::current_uid();
        let uname = passwd.iter().find(|e| e.uid == me).map(|e| e.username.as_str()).unwrap_or("current");
        push(&format!("podman-user-{me}"), "podman", "rootless", uname, Some(me), &format!("{xdg}/podman/podman.sock"));
    }
    for e in &passwd {
        if e.uid >= 1000 {
            push(
                &format!("podman-user-{}", e.uid),
                "podman",
                "rootless",
                &e.username,
                Some(e.uid),
                &format!("/run/user/{}/podman/podman.sock", e.uid),
            );
        }
    }
    out
}

fn parse_http_head(head: &[u8]) -> (u16, bool) {
    let status: u16 = head
        .split(|&b| b == b'\n')
        .next()
        .and_then(|line| line.split(|&b| b == b' ' || b == b'\t').filter(|p| !p.is_empty()).nth(1))
        .and_then(|s| std::str::from_utf8(s).ok())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let is_chunked = head.split(|&b| b == b'\n').any(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if let Some(colon) = line.iter().position(|&b| b == b':') {
            let k = line[..colon].trim_ascii();
            let v = line[colon + 1..].trim_ascii();
            k.eq_ignore_ascii_case(b"transfer-encoding")
                && v.windows(7).any(|w| w.eq_ignore_ascii_case(b"chunked"))
        } else {
            false
        }
    });
    (status, is_chunked)
}

async fn connect_and_send(socket: &str, method: &str, path: &str, body: Option<&[u8]>) -> Result<UnixStream, String> {
    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, UnixStream::connect(socket))
        .await
        .map_err(|_| format!("timeout connecting to {socket}"))?
        .map_err(|e| format!("connect {socket}: {e}"))?;
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    if let Some(b) = body {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
    } else if matches!(method, "POST" | "PUT") {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");
    tokio::time::timeout(CONNECT_TIMEOUT, async {
        stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        if let Some(b) = body {
            stream.write_all(b).await.map_err(|e| e.to_string())?;
        }
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| "timeout writing to container runtime".to_string())??;
    Ok(stream)
}

/// Minimal HTTP/1.1 client over a Unix socket with connect/write/read timeouts and body cap.
pub async fn unix_request_timeout(
    socket: &str,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<(u16, Vec<u8>), String> {
    let mut stream = connect_and_send(socket, method, path, body).await?;
    let mut raw = Vec::new();
    let read_fut = async {
        let mut buf = [0u8; 16384];
        loop {
            match stream.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if raw.len().saturating_add(n) > MAX_BUFFERED_BODY {
                        return Err("runtime response exceeded size limit".to_string());
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok::<_, String>(())
    };
    tokio::time::timeout(timeout, read_fut)
        .await
        .map_err(|_| "timeout talking to container runtime".to_string())??;

    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("malformed runtime response")?;
    let (status, is_chunked) = parse_http_head(&raw[..split]);
    let body_bytes = if is_chunked {
        decode_chunked(&raw[split + 4..])
    } else {
        raw.drain(..split + 4);
        raw
    };
    Ok((status, body_bytes))
}

pub async fn unix_request(socket: &str, method: &str, path: &str, body: Option<&[u8]>) -> Result<(u16, Vec<u8>), String> {
    unix_request_timeout(socket, method, path, body, DEFAULT_READ_TIMEOUT).await
}

/// Streaming HTTP/1.1 response over a Unix socket (supports incremental chunked transfer-encoding).
pub struct UnixHttpStream {
    pub status: u16,
    is_chunked: bool,
    stream: UnixStream,
    buf: Vec<u8>,
    eof: bool,
    // For chunked decoding: remaining bytes of current chunk to emit (None = waiting for chunk size line).
    chunk_rem: Option<usize>,
    skip_crlf: bool,
}

impl UnixHttpStream {
    pub async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        loop {
            if !self.is_chunked {
                if !self.buf.is_empty() {
                    return Ok(Some(std::mem::take(&mut self.buf)));
                }
                if self.eof {
                    return Ok(None);
                }
                let mut tmp = [0u8; 8192];
                let n = self.stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    self.eof = true;
                    return Ok(None);
                }
                return Ok(Some(tmp[..n].to_vec()));
            }

            // Incremental HTTP/1.1 chunked transfer decoding.
            if self.skip_crlf {
                if self.buf.len() >= 2 {
                    if &self.buf[..2] == b"\r\n" {
                        self.buf.drain(..2);
                    }
                    self.skip_crlf = false;
                } else if self.eof {
                    return Ok(None);
                }
            }

            if let Some(rem) = self.chunk_rem {
                if !self.skip_crlf && !self.buf.is_empty() {
                    let take = rem.min(self.buf.len());
                    let data: Vec<u8> = self.buf.drain(..take).collect();
                    if take == rem {
                        self.chunk_rem = None;
                        self.skip_crlf = true;
                    } else {
                        self.chunk_rem = Some(rem - take);
                    }
                    return Ok(Some(data));
                }
            } else if !self.skip_crlf {
                if let Some(pos) = self.buf.windows(2).position(|w| w == b"\r\n") {
                    let line: Vec<u8> = self.buf.drain(..pos).collect();
                    self.buf.drain(..2);
                    let hex_part = line.split(|&b| b == b';').next().unwrap_or(b"").trim_ascii();
                    let hex_str = std::str::from_utf8(hex_part).map_err(|_| "invalid chunk header")?;
                    let size = usize::from_str_radix(hex_str, 16).map_err(|_| "invalid chunk size")?;
                    if size == 0 {
                        self.eof = true;
                        return Ok(None);
                    }
                    self.chunk_rem = Some(size);
                    continue;
                }
            }

            if self.eof {
                return Ok(None);
            }
            let mut tmp = [0u8; 8192];
            let n = self.stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
            if n == 0 {
                self.eof = true;
                return Ok(None);
            }
            self.buf.extend_from_slice(&tmp[..n]);
        }
    }
}

pub async fn unix_stream(socket: &str, method: &str, path: &str, body: Option<&[u8]>) -> Result<UnixHttpStream, String> {
    let mut stream = connect_and_send(socket, method, path, body).await?;
    let mut buf = Vec::with_capacity(4096);
    let split = tokio::time::timeout(DEFAULT_READ_TIMEOUT, async {
        let mut tmp = [0u8; 4096];
        loop {
            if let Some(idx) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                return Ok::<_, String>(idx);
            }
            if buf.len() > 64 * 1024 {
                return Err("runtime response headers too large".to_string());
            }
            let n = stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("runtime closed connection before headers".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
    })
    .await
    .map_err(|_| "timeout waiting for runtime headers".to_string())??;
    let (status, is_chunked) = parse_http_head(&buf[..split]);
    buf.drain(..split + 4);
    Ok(UnixHttpStream {
        status,
        is_chunked,
        stream,
        buf,
        eof: false,
        chunk_rem: None,
        skip_crlf: false,
    })
}

fn decode_chunked(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut pos = 0usize;
    while pos < data.len() {
        let Some(rel_end) = data[pos..].windows(2).position(|w| w == b"\r\n") else { break };
        let end = pos + rel_end;
        let line = &data[pos..end];
        let hex_part = line.split(|&b| b == b';').next().unwrap_or(b"").trim_ascii();
        let Ok(hex_str) = std::str::from_utf8(hex_part) else { break };
        let Ok(size) = usize::from_str_radix(hex_str, 16) else { break };
        if size == 0 {
            break;
        }
        let start = end + 2;
        let finish = start.saturating_add(size).min(data.len());
        out.extend_from_slice(&data[start..finish]);
        pos = finish.saturating_add(2);
    }
    out
}

/// Stateful O(N) streaming decoder for Docker/Podman multiplexed log frames.
/// Preserves stream id (`1` = stdout, `2` = stderr) and handles partial frames split across reads.
pub struct LogFrameDecoder {
    buf: Vec<u8>,
    pos: usize,
    plain_mode: Option<bool>,
}

impl LogFrameDecoder {
    pub fn new() -> Self {
        Self { buf: Vec::new(), pos: 0, plain_mode: None }
    }

    pub fn push(&mut self, data: &[u8]) -> Vec<(u8, String)> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        loop {
            let rem = &self.buf[self.pos..];
            if rem.is_empty() {
                break;
            }
            if self.plain_mode == Some(true) {
                let s = String::from_utf8_lossy(rem).into_owned();
                self.pos = self.buf.len();
                out.push((1, s));
                break;
            }
            if rem.len() < 8 {
                break;
            }
            let stream_id = rem[0];
            let header_pad = [rem[1], rem[2], rem[3]];
            let size = u32::from_be_bytes([rem[4], rem[5], rem[6], rem[7]]) as usize;
            let looks_framed = stream_id <= 2 && header_pad == [0, 0, 0] && size <= 16 * 1024 * 1024;
            if !looks_framed {
                self.plain_mode = Some(true);
                let s = String::from_utf8_lossy(rem).into_owned();
                self.pos = self.buf.len();
                out.push((1, s));
                break;
            }
            self.plain_mode = Some(false);
            if rem.len() < 8 + size {
                break;
            }
            let text = String::from_utf8_lossy(&rem[8..8 + size]).into_owned();
            self.pos += 8 + size;
            out.push((stream_id, text));
        }
        // Compact once per push in O(1) amortized instead of O(N²) per frame.
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        } else if self.pos > 64 * 1024 && self.pos * 2 >= self.buf.len() {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
        out
    }

    pub fn flush(&mut self) -> Vec<(u8, String)> {
        if self.pos >= self.buf.len() {
            self.buf.clear();
            self.pos = 0;
            return Vec::new();
        }
        let s = String::from_utf8_lossy(&self.buf[self.pos..]).into_owned();
        self.buf.clear();
        self.pos = 0;
        vec![(1, s)]
    }
}

/// Demux Docker/Podman multiplexed log stream (8-byte frame headers) into plain text.
pub fn demux_log_stream(data: &[u8]) -> String {
    let mut dec = LogFrameDecoder::new();
    let mut out = String::with_capacity(data.len());
    for (_sid, chunk) in dec.push(data) {
        out.push_str(&chunk);
    }
    for (_sid, chunk) in dec.flush() {
        out.push_str(&chunk);
    }
    out
}

/// Split an RFC3339-prefixed Docker log line into `(timestamp, line)`.
pub fn split_log_timestamp(raw: &str) -> (Option<&str>, &str) {
    if raw.len() >= 20 {
        if let Some(sp) = raw.find(' ') {
            let ts = &raw[..sp];
            // Basic RFC3339 shape: YYYY-MM-DDTHH:MM:SS...Z
            let b = ts.as_bytes();
            if b.len() >= 20
                && b[4] == b'-'
                && b[7] == b'-'
                && b[10] == b'T'
                && b[13] == b':'
                && b[16] == b':'
                && (ts.ends_with('Z') || ts.contains('+'))
            {
                return (Some(ts), &raw[sp + 1..]);
            }
        }
    }
    (None, raw)
}

pub async fn runtime_version(rt: &RuntimeCandidate) -> anyhow::Result<Option<String>> {
    let (status, body) = unix_request_timeout(&rt.socket, "GET", "/version", None, VERSION_TIMEOUT)
        .await
        .map_err(|e| anyhow::anyhow!(e))?;
    if !(200..300).contains(&status) {
        anyhow::bail!("runtime returned HTTP {status}");
    }
    let v: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    Ok(v.get("Version").or_else(|| v.get("version")).and_then(|x| x.as_str()).map(|s| s.to_string()))
}

#[allow(dead_code)]
pub async fn invalidate_runtimes_cache(state: &AppState) {
    let mut at = state.runtimes_cache_at.lock().await;
    *at = None;
}

/// Parallel + TTL-cached runtime discovery.
pub async fn discover_runtimes_opts(state: &AppState, force_refresh: bool) -> Vec<RuntimeInfo> {
    if !force_refresh {
        let cached_at = *state.runtimes_cache_at.lock().await;
        if let Some(t) = cached_at {
            if t.elapsed() < RUNTIMES_CACHE_TTL {
                let cache = state.runtimes_cache.lock().await;
                if !cache.is_empty() {
                    return cache.clone();
                }
            }
        }
    }
    let candidates = discover_candidates();
    let probes = candidates.into_iter().map(|cand| async move {
        match runtime_version(&cand).await {
            Ok(version) => RuntimeInfo {
                id: cand.id,
                engine: cand.engine,
                scope: cand.scope,
                owner: cand.owner,
                uid: cand.uid,
                socket: cand.socket,
                available: true,
                version,
                error: None,
            },
            Err(e) => RuntimeInfo {
                id: cand.id,
                engine: cand.engine,
                scope: cand.scope,
                owner: cand.owner,
                uid: cand.uid,
                socket: cand.socket,
                available: false,
                version: None,
                error: Some(e.to_string()),
            },
        }
    });
    let out: Vec<RuntimeInfo> = join_all(probes).await;
    {
        let mut cache = state.runtimes_cache.lock().await;
        *cache = out.clone();
    }
    {
        let mut at = state.runtimes_cache_at.lock().await;
        *at = Some(Instant::now());
    }
    out
}

pub async fn discover_runtimes(state: &AppState) -> Vec<RuntimeInfo> {
    discover_runtimes_opts(state, false).await
}

pub async fn resolve_runtime(state: &AppState, runtime_id: &str) -> Result<RuntimeInfo, ApiErr> {
    {
        let cache = state.runtimes_cache.lock().await;
        if let Some(r) = cache.iter().find(|r| r.id == runtime_id) {
            return Ok(r.clone());
        }
    }
    let fresh = discover_runtimes_opts(state, true).await;
    fresh
        .into_iter()
        .find(|r| r.id == runtime_id)
        .ok_or_else(|| ApiErr::not_found("runtime not found"))
}

pub fn parse_health_from_status(status: &str) -> Option<String> {
    let lower = status.to_ascii_lowercase();
    if lower.contains("(healthy)") {
        Some("healthy".into())
    } else if lower.contains("(unhealthy)") {
        Some("unhealthy".into())
    } else if lower.contains("(health: starting)") {
        Some("starting".into())
    } else {
        None
    }
}

pub fn parse_exit_code_from_status(status: &str) -> Option<i64> {
    let rest = status.strip_prefix("Exited (")?;
    let end = rest.find(')')?;
    rest[..end].parse::<i64>().ok()
}

fn map_container(v: &Value, rt: &RuntimeInfo, update: Option<bool>) -> ContainerInfo {
    let id = v.get("Id").or_else(|| v.get("id")).and_then(|x| x.as_str()).unwrap_or("").to_string();
    let names = v.get("Names").and_then(|x| x.as_array());
    let name = names
        .and_then(|a| a.first())
        .and_then(|n| n.as_str())
        .map(|s| s.trim_start_matches('/').to_string())
        .unwrap_or_else(|| id.chars().take(12).collect());
    let image = v.get("Image").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let state = v.get("State").and_then(Value::as_str).map(str::trim)
        .filter(|s| !s.is_empty()).unwrap_or("unknown").to_ascii_lowercase();
    let status = v.get("Status").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let created = v.get("Created").and_then(|x| x.as_i64()).unwrap_or(0);
    let mut ports = Vec::new();
    if let Some(arr) = v.get("Ports").and_then(|x| x.as_array()) {
        for p in arr {
            let privp = p.get("PrivatePort").and_then(|x| x.as_u64()).unwrap_or(0);
            let proto = p.get("Type").and_then(|x| x.as_str()).unwrap_or("tcp");
            match p.get("PublicPort").and_then(|x| x.as_u64()) {
                Some(pubp) if pubp != 0 => {
                    let ip = p.get("IP").and_then(|x| x.as_str()).unwrap_or("");
                    if !ip.is_empty() && ip != "0.0.0.0" && ip != "::" {
                        ports.push(format!("{ip}:{pubp}->{privp}/{proto}"));
                    } else {
                        ports.push(format!("{pubp}->{privp}/{proto}"));
                    }
                }
                _ => ports.push(format!("{privp}/{proto}")),
            }
        }
    }
    let labels = v.get("Labels");
    // Only treat genuine Compose project labels as a stack (never org.opencontainers.image.title).
    let stack = labels
        .and_then(|l| l.get("com.docker.compose.project").or_else(|| l.get("io.podman.compose.project")))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let path_label = |key: &str| labels?.get(key)?.as_str()
        .map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let compose_service = labels
        .and_then(|l| l.get("com.docker.compose.service").or_else(|| l.get("io.podman.compose.service")))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let health = parse_health_from_status(&status);
    let exit_code = if state.eq_ignore_ascii_case("exited") {
        parse_exit_code_from_status(&status)
    } else {
        None
    };
    let command = v.get("Command").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let mounts_count = v.get("Mounts").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0);
    let mut networks: Vec<String> = v
        .get("NetworkSettings")
        .and_then(|ns| ns.get("Networks"))
        .and_then(|n| n.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    networks.sort();
    ContainerInfo {
        id,
        name,
        image,
        state,
        status,
        engine: rt.engine.clone(),
        runtime_id: rt.id.clone(),
        owner: rt.owner.clone(),
        stack,
        compose_service,
        compose_working_dir: path_label("com.docker.compose.project.working_dir"),
        compose_config_files: path_label("com.docker.compose.project.config_files"),
        health,
        exit_code,
        command,
        mounts_count,
        networks,
        ports,
        created,
        update_available: update.unwrap_or(false),
    }
}

/// Parallel runtime discovery + parallel container listing across all available sockets.
pub async fn list_containers_with_runtimes(
    state: &AppState,
    force_refresh: bool,
) -> (Vec<RuntimeInfo>, Vec<ContainerInfo>, Vec<String>) {
    let runtimes = discover_runtimes_opts(state, force_refresh).await;
    let updates_map: HashMap<(String, String), bool> = state
        .db
        .list_updates()
        .into_iter()
        .map(|u| ((u.runtime_id, u.container_id), u.update_available))
        .collect();
    let updates_ref = &updates_map;

    let futs = runtimes.iter().filter(|r| r.available).map(|rt| {
        let rt_clone = rt.clone();
        async move {
            let res = unix_request(&rt_clone.socket, "GET", "/containers/json?all=true", None).await;
            (rt_clone, res)
        }
    });
    let results = join_all(futs).await;

    let mut out = Vec::new();
    let mut errors = Vec::new();
    for (rt, res) in results {
        let (status, body) = match res {
            Ok(x) => x,
            Err(e) => {
                errors.push(format!("{}: {e}", rt.id));
                continue;
            }
        };
        if !(200..300).contains(&status) {
            errors.push(format!("{}: HTTP {status}", rt.id));
            continue;
        }
        if let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&body) {
            for v in &arr {
                let cid = v.get("Id").and_then(|x| x.as_str()).unwrap_or("");
                let short: String = cid.chars().take(12).collect();
                let upd = updates_ref
                    .get(&(rt.id.clone(), cid.to_string()))
                    .copied()
                    .or_else(|| updates_ref.get(&(rt.id.clone(), short)).copied());
                out.push(map_container(v, &rt, upd));
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    (runtimes, out, errors)
}

pub async fn list_containers(state: &AppState) -> Vec<ContainerInfo> {
    list_containers_with_runtimes(state, false).await.1
}

/// Extract published host ports across containers on a given runtime for conflict checks.
#[allow(dead_code)]
pub fn find_port_conflicts(
    containers: &[ContainerInfo],
    runtime_id: Option<&str>,
    requested_host_ports: &[(u16, String)],
    exclude_stack: Option<&str>,
) -> Vec<String> {
    let mut conflicts = Vec::new();
    for (port, proto) in requested_host_ports {
        let proto_l = proto.to_ascii_lowercase();
        for c in containers {
            if let Some(rid) = runtime_id {
                if c.runtime_id != rid {
                    continue;
                }
            }
            if let Some(st) = exclude_stack {
                if c.stack.as_deref() == Some(st) {
                    continue;
                }
            }
            for p in &c.ports {
                if let Some((left, right)) = p.split_once("->") {
                    let host_part = left.rsplit(':').next().unwrap_or(left);
                    let r_proto = right.split('/').nth(1).unwrap_or("tcp").to_ascii_lowercase();
                    if host_part == port.to_string() && r_proto == proto_l {
                        conflicts.push(format!("port {port}/{proto_l} is already bound by container '{}'", c.name));
                    }
                }
            }
        }
    }
    conflicts.sort();
    conflicts.dedup();
    conflicts
}

pub async fn container_logs(state: &AppState, runtime_id: &str, id: &str, tail: usize) -> ApiResult<Vec<String>> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/containers/{}/logs?stdout=true&stderr=true&tail={}", enc(id), tail);
    let (status, body) = unix_request(&rt.socket, "GET", &path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("runtime HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    let text = demux_log_stream(&body);
    Ok(text.lines().map(|s| s.to_string()).collect())
}

pub async fn inspect_container(
    state: &AppState,
    runtime_id: &str,
    id: &str,
    redact_env: bool,
) -> ApiResult<ContainerInspect> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/containers/{}/json", enc(id));
    let (status, body) = unix_request(&rt.socket, "GET", &path, None).await.map_err(ApiErr::internal)?;
    if status == 404 {
        return Err(ApiErr::not_found("container not found"));
    }
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("runtime HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    let raw: Value = serde_json::from_slice(&body).map_err(|e| ApiErr::internal(e.to_string()))?;
    Ok(parse_inspect(&raw, &rt, redact_env))
}

fn str_vec(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(arr)) => arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect(),
        Some(Value::String(s)) if !s.is_empty() => vec![s.clone()],
        _ => Vec::new(),
    }
}

pub fn parse_inspect(v: &Value, rt: &RuntimeInfo, redact_env: bool) -> ContainerInspect {
    let cid = v.get("Id").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let name = v.get("Name").and_then(|x| x.as_str()).unwrap_or("").trim_start_matches('/').to_string();
    let st = v.get("State");
    let cfg = v.get("Config");
    let hc = v.get("HostConfig");
    let health = st.and_then(|s| s.get("Health"));
    let hc_def = cfg.and_then(|c| c.get("Healthcheck"));

    let mut env = Vec::new();
    if let Some(arr) = cfg.and_then(|c| c.get("Env")).and_then(|x| x.as_array()) {
        for item in arr.iter().filter_map(|x| x.as_str()) {
            if let Some((k, val)) = item.split_once('=') {
                env.push((k.to_string(), if redact_env { "••••••••".to_string() } else { val.to_string() }));
            } else {
                env.push((item.to_string(), String::new()));
            }
        }
    }
    env.sort_by(|a, b| a.0.cmp(&b.0));

    let mut labels = BTreeMap::new();
    if let Some(obj) = cfg.and_then(|c| c.get("Labels")).and_then(|x| x.as_object()) {
        for (k, val) in obj {
            labels.insert(k.clone(), val.as_str().unwrap_or("").to_string());
        }
    }

    let mounts = v
        .get("Mounts")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .map(|m| ContainerMount {
                    mount_type: m.get("Type").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    source: m.get("Source").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    destination: m.get("Destination").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    mode: m.get("Mode").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    rw: m.get("RW").and_then(|x| x.as_bool()).unwrap_or(false),
                    name: m.get("Name").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string()),
                })
                .collect()
        })
        .unwrap_or_default();

    let mut networks = Vec::new();
    if let Some(obj) = v.get("NetworkSettings").and_then(|ns| ns.get("Networks")).and_then(|x| x.as_object()) {
        for (net_name, n) in obj {
            networks.push(ContainerNetworkAttachment {
                name: net_name.clone(),
                network_id: n.get("NetworkID").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                ip_address: n.get("IPAddress").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                gateway: n.get("Gateway").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                mac_address: n.get("MacAddress").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                aliases: str_vec(n.get("Aliases")),
            });
        }
    }
    networks.sort_by(|a, b| a.name.cmp(&b.name));

    let mut ports = Vec::new();
    if let Some(obj) = v.get("NetworkSettings").and_then(|ns| ns.get("Ports")).and_then(|x| x.as_object()) {
        for (cp, bindings) in obj {
            if let Some(arr) = bindings.as_array() {
                for b in arr {
                    ports.push(ContainerPortBinding {
                        container_port: cp.clone(),
                        host_ip: b.get("HostIp").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        host_port: b.get("HostPort").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    });
                }
            } else {
                ports.push(ContainerPortBinding { container_port: cp.clone(), host_ip: String::new(), host_port: String::new() });
            }
        }
    }
    ports.sort_by(|a, b| a.container_port.cmp(&b.container_port));

    let health_logs = health
        .and_then(|h| h.get("Log"))
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .rev()
                .take(10)
                .map(|l| ContainerHealthLog {
                    start: l.get("Start").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    end: l.get("End").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    exit_code: l.get("ExitCode").and_then(|x| x.as_i64()).unwrap_or(0),
                    output: l.get("Output").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(),
                })
                .collect()
        })
        .unwrap_or_default();

    // Redact env inside raw JSON too for viewer role so secrets never leak.
    let mut raw_out = v.clone();
    if redact_env {
        if let Some(env_arr) = raw_out.get_mut("Config").and_then(|c| c.get_mut("Env")).and_then(|e| e.as_array_mut()) {
            for item in env_arr.iter_mut() {
                if let Some(s) = item.as_str() {
                    if let Some((k, _)) = s.split_once('=') {
                        *item = Value::String(format!("{k}=••••••••"));
                    }
                }
            }
        }
    }

    ContainerInspect {
        id: cid,
        name,
        runtime_id: rt.id.clone(),
        engine: rt.engine.clone(),
        owner: rt.owner.clone(),
        image: cfg.and_then(|c| c.get("Image")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        image_id: v.get("Image").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        state: st.and_then(|s| s.get("Status")).and_then(|x| x.as_str()).unwrap_or("unknown").to_string(),
        running: st.and_then(|s| s.get("Running")).and_then(|x| x.as_bool()).unwrap_or(false),
        paused: st.and_then(|s| s.get("Paused")).and_then(|x| x.as_bool()).unwrap_or(false),
        restarting: st.and_then(|s| s.get("Restarting")).and_then(|x| x.as_bool()).unwrap_or(false),
        oom_killed: st.and_then(|s| s.get("OOMKilled")).and_then(|x| x.as_bool()).unwrap_or(false),
        pid: st.and_then(|s| s.get("Pid")).and_then(|x| x.as_i64()).unwrap_or(0),
        exit_code: st.and_then(|s| s.get("ExitCode")).and_then(|x| x.as_i64()).unwrap_or(0),
        error: st.and_then(|s| s.get("Error")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        created: v.get("Created").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        started_at: st.and_then(|s| s.get("StartedAt")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        finished_at: st.and_then(|s| s.get("FinishedAt")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        restart_policy: hc.and_then(|h| h.get("RestartPolicy")).and_then(|r| r.get("Name")).and_then(|x| x.as_str()).unwrap_or("no").to_string(),
        restart_max_retries: hc.and_then(|h| h.get("RestartPolicy")).and_then(|r| r.get("MaximumRetryCount")).and_then(|x| x.as_i64()).unwrap_or(0),
        restart_count: v.get("RestartCount").and_then(|x| x.as_i64()).unwrap_or(0),
        command: str_vec(cfg.and_then(|c| c.get("Cmd"))),
        entrypoint: str_vec(cfg.and_then(|c| c.get("Entrypoint"))),
        working_dir: cfg.and_then(|c| c.get("WorkingDir")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        user: cfg.and_then(|c| c.get("User")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        hostname: cfg.and_then(|c| c.get("Hostname")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        network_mode: hc.and_then(|h| h.get("NetworkMode")).and_then(|x| x.as_str()).unwrap_or("").to_string(),
        privileged: hc.and_then(|h| h.get("Privileged")).and_then(|x| x.as_bool()).unwrap_or(false),
        memory_limit_bytes: hc.and_then(|h| h.get("Memory")).and_then(|x| x.as_i64()).unwrap_or(0),
        nano_cpus: hc.and_then(|h| h.get("NanoCpus")).and_then(|x| x.as_i64()).unwrap_or(0),
        pids_limit: hc.and_then(|h| h.get("PidsLimit")).and_then(|x| x.as_i64()).filter(|&n| n > 0),
        health_status: health.and_then(|h| h.get("Status")).and_then(|x| x.as_str()).map(|s| s.to_string()),
        health_failing_streak: health.and_then(|h| h.get("FailingStreak")).and_then(|x| x.as_i64()).unwrap_or(0),
        health_test: str_vec(hc_def.and_then(|h| h.get("Test"))),
        health_interval_ns: hc_def.and_then(|h| h.get("Interval")).and_then(|x| x.as_i64()).unwrap_or(0),
        health_timeout_ns: hc_def.and_then(|h| h.get("Timeout")).and_then(|x| x.as_i64()).unwrap_or(0),
        health_retries: hc_def.and_then(|h| h.get("Retries")).and_then(|x| x.as_i64()).unwrap_or(0),
        health_logs,
        env,
        env_redacted: redact_env,
        labels,
        mounts,
        networks,
        ports,
        raw: raw_out,
    }
}

/// Normalize Docker/Podman stats payload (Portainer/Dozzle/Beszel edge-case rules).
pub fn normalize_stats(v: &Value, runtime_id: &str, id: &str) -> ContainerStats {
    let cpu_total = v.pointer("/cpu_stats/cpu_usage/total_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let precpu_total = v.pointer("/precpu_stats/cpu_usage/total_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let sys_total = v.pointer("/cpu_stats/system_cpu_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let presys_total = v.pointer("/precpu_stats/system_cpu_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let online_cpus = v
        .pointer("/cpu_stats/online_cpus")
        .and_then(|x| x.as_u64())
        .filter(|&n| n > 0)
        .or_else(|| {
            v.pointer("/cpu_stats/cpu_usage/percpu_usage")
                .and_then(|x| x.as_array())
                .map(|a| a.len() as u64)
                .filter(|&n| n > 0)
        })
        .unwrap_or(1);

    let cpu_delta = cpu_total.saturating_sub(precpu_total) as f64;
    let sys_delta = sys_total.saturating_sub(presys_total) as f64;
    let has_valid_precpu = precpu_total > 0 && presys_total > 0 && sys_delta > 0.0;
    let cpu_pct = if has_valid_precpu && cpu_delta >= 0.0 {
        ((cpu_delta / sys_delta) * (online_cpus as f64) * 100.0).min(online_cpus as f64 * 100.0)
    } else if let Some(podman_cpu) = v.pointer("/cpu_stats/cpu").and_then(|x| x.as_f64()).filter(|&n| n.is_finite() && n >= 0.0) {
        podman_cpu.min(online_cpus as f64 * 100.0)
    } else {
        0.0
    };

    let mem_usage = v.pointer("/memory_stats/usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let mem_cache = v
        .pointer("/memory_stats/stats/cache")
        .or_else(|| v.pointer("/memory_stats/stats/total_inactive_file"))
        .or_else(|| v.pointer("/memory_stats/stats/inactive_file"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let mem_used = mem_usage.saturating_sub(mem_cache);
    let mem_limit = v.pointer("/memory_stats/limit").and_then(|x| x.as_u64()).unwrap_or(0);
    let mem_pct = if mem_limit > 0 { (mem_used as f64 / mem_limit as f64) * 100.0 } else { 0.0 };

    let (mut rx, mut tx) = (0u64, 0u64);
    if let Some(nets) = v.get("networks").and_then(|x| x.as_object()) {
        for n in nets.values() {
            rx = rx.saturating_add(n.get("rx_bytes").and_then(|x| x.as_u64()).unwrap_or(0));
            tx = tx.saturating_add(n.get("tx_bytes").and_then(|x| x.as_u64()).unwrap_or(0));
        }
    }

    let (mut blk_r, mut blk_w) = (0u64, 0u64);
    if let Some(arr) = v.pointer("/blkio_stats/io_service_bytes_recursive").and_then(|x| x.as_array()) {
        for item in arr {
            let op = item.get("op").and_then(|x| x.as_str()).unwrap_or("");
            let val = item.get("value").and_then(|x| x.as_u64()).unwrap_or(0);
            if op.eq_ignore_ascii_case("read") {
                blk_r = blk_r.saturating_add(val);
            } else if op.eq_ignore_ascii_case("write") {
                blk_w = blk_w.saturating_add(val);
            }
        }
    }

    let pids = v.pointer("/pids_stats/current").and_then(|x| x.as_u64()).unwrap_or(0);
    let read_at = v.get("read").and_then(|x| x.as_str()).unwrap_or("").to_string();

    ContainerStats {
        runtime_id: runtime_id.to_string(),
        id: id.to_string(),
        cpu_pct: (cpu_pct * 100.0).round() / 100.0,
        mem_used_bytes: mem_used,
        mem_limit_bytes: mem_limit,
        mem_pct: (mem_pct * 100.0).round() / 100.0,
        net_rx_bytes: rx,
        net_tx_bytes: tx,
        blk_read_bytes: blk_r,
        blk_write_bytes: blk_w,
        pids,
        read_at,
    }
}

fn refine_cpu_pct_with_sample(
    samples: &std::sync::Mutex<HashMap<(String, String), (u64, std::time::Instant, f64)>>,
    v: &Value,
    engine: &str,
    runtime_id: &str,
    id: &str,
    stats: &mut ContainerStats,
) {
    let cpu_total = v.pointer("/cpu_stats/cpu_usage/total_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    if cpu_total == 0 {
        return;
    }
    let precpu_total = v.pointer("/precpu_stats/cpu_usage/total_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let presys_total = v.pointer("/precpu_stats/system_cpu_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let sys_total = v.pointer("/cpu_stats/system_cpu_usage").and_then(|x| x.as_u64()).unwrap_or(0);
    let has_valid_precpu = precpu_total > 0 && presys_total > 0 && sys_total > presys_total;
    let is_podman = engine.eq_ignore_ascii_case("podman") || v.pointer("/cpu_stats/cpu").is_some();

    // Trust Docker's server-side delta when it actually populated precpu_stats.
    if has_valid_precpu && !is_podman {
        return;
    }

    let online_cpus = v
        .pointer("/cpu_stats/online_cpus")
        .and_then(|x| x.as_u64())
        .filter(|&n| n > 0)
        .or_else(|| {
            v.pointer("/cpu_stats/cpu_usage/percpu_usage")
                .and_then(|x| x.as_array())
                .map(|a| a.len() as u64)
                .filter(|&n| n > 0)
        })
        .unwrap_or(1);
    let max_pct = online_cpus as f64 * 100.0;
    let now = std::time::Instant::now();
    let key = (runtime_id.to_string(), id.to_string());

    let Ok(mut map) = samples.lock() else {
        return;
    };
    match map.get(&key).copied() {
        Some((prev_total, prev_at, prev_pct)) => {
            if cpu_total < prev_total {
                // Container restarted; reset baseline.
                stats.cpu_pct = 0.0;
                map.insert(key, (cpu_total, now, 0.0));
                return;
            }
            let dt_ns = now.duration_since(prev_at).as_nanos();
            if dt_ns < 200_000_000 {
                // Rapid repeat poll: keep the last smoothed value and baseline.
                stats.cpu_pct = prev_pct;
                return;
            }
            let cpu_delta = cpu_total - prev_total;
            let pct = ((cpu_delta as f64 / dt_ns as f64) * 100.0).clamp(0.0, max_pct);
            let rounded = (pct * 100.0).round() / 100.0;
            stats.cpu_pct = rounded;
            map.insert(key, (cpu_total, now, rounded));
        }
        None => {
            map.insert(key, (cpu_total, now, stats.cpu_pct));
        }
    }
}

pub async fn container_stats(state: &AppState, runtime_id: &str, id: &str) -> ApiResult<ContainerStats> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/containers/{}/stats?stream=false&one-shot=1", enc(id));
    let (status, body) = unix_request_timeout(&rt.socket, "GET", &path, None, Duration::from_secs(10))
        .await
        .map_err(ApiErr::internal)?;
    if status == 404 {
        return Err(ApiErr::not_found("container not found"));
    }
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("stats HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    let v: Value = serde_json::from_slice(&body).map_err(|e| ApiErr::internal(e.to_string()))?;
    let mut stats = normalize_stats(&v, runtime_id, id);
    refine_cpu_pct_with_sample(&state.container_cpu_samples, &v, &rt.engine, runtime_id, id, &mut stats);
    Ok(stats)
}

/// Batched concurrent stats for all running containers across all available runtimes.
pub async fn all_container_stats(state: &AppState) -> Vec<ContainerStats> {
    let (runtimes, containers, _) = list_containers_with_runtimes(state, false).await;
    let sock_map: HashMap<String, (String, String)> = runtimes
        .into_iter()
        .filter(|r| r.available)
        .map(|r| (r.id, (r.socket, r.engine)))
        .collect();
    let sem = Arc::new(Semaphore::new(16));
    let samples = state.container_cpu_samples.clone();
    let futs = containers
        .into_iter()
        .filter(|c| c.state.eq_ignore_ascii_case("running"))
        .filter_map(|c| {
            let (sock, engine) = sock_map.get(&c.runtime_id)?.clone();
            let sem = sem.clone();
            let samples = samples.clone();
            Some(async move {
                let _permit = sem.acquire_owned().await.ok()?;
                let path = format!("/containers/{}/stats?stream=false&one-shot=1", enc(&c.id));
                let (status, body) = unix_request_timeout(&sock, "GET", &path, None, Duration::from_secs(5)).await.ok()?;
                if !(200..300).contains(&status) {
                    return None;
                }
                let v: Value = serde_json::from_slice(&body).ok()?;
                let mut stats = normalize_stats(&v, &c.runtime_id, &c.id);
                refine_cpu_pct_with_sample(&samples, &v, &engine, &c.runtime_id, &c.id, &mut stats);
                Some(stats)
            })
        });
    join_all(futs).await.into_iter().flatten().collect()
}

pub async fn container_top(state: &AppState, runtime_id: &str, id: &str) -> ApiResult<ContainerTop> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/containers/{}/top", enc(id));
    let (status, body) = unix_request(&rt.socket, "GET", &path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("top HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    let v: Value = serde_json::from_slice(&body).map_err(|e| ApiErr::internal(e.to_string()))?;
    let titles = str_vec(v.get("Titles"));
    let processes = v
        .get("Processes")
        .and_then(|x| x.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|r| r.as_array().map(|cols| cols.iter().map(|c| c.as_str().unwrap_or("").to_string()).collect()))
                .collect()
        })
        .unwrap_or_default();
    Ok(ContainerTop { titles, processes })
}

pub async fn container_action_opts(
    state: &AppState,
    runtime_id: &str,
    id: &str,
    action: &str,
    force: bool,
    remove_volumes: bool,
) -> ApiResult<()> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let (method, path) = match action {
        "start" => ("POST", format!("/containers/{}/start", enc(id))),
        "stop" => ("POST", format!("/containers/{}/stop", enc(id))),
        "restart" => ("POST", format!("/containers/{}/restart", enc(id))),
        "pause" => ("POST", format!("/containers/{}/pause", enc(id))),
        "unpause" => ("POST", format!("/containers/{}/unpause", enc(id))),
        "kill" => ("POST", format!("/containers/{}/kill", enc(id))),
        "remove" => (
            "DELETE",
            format!(
                "/containers/{}?force={}&v={}",
                enc(id),
                if force { "true" } else { "false" },
                if remove_volumes { "true" } else { "false" }
            ),
        ),
        _ => return Err(ApiErr::bad("unsupported action")),
    };
    let (status, body) = unix_request(&rt.socket, method, &path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) && status != 304 {
        return Err(ApiErr::internal(format!("runtime HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(())
}

#[allow(dead_code)]
pub async fn container_action(state: &AppState, runtime_id: &str, id: &str, action: &str) -> ApiResult<()> {
    container_action_opts(state, runtime_id, id, action, true, false).await
}

pub fn validate_container_name(name: &str) -> ApiResult<()> {
    let n = name.trim();
    if n.is_empty() || n.len() > 128 || !n.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return Err(ApiErr::bad("invalid container name"));
    }
    Ok(())
}

pub async fn rename_container(state: &AppState, runtime_id: &str, id: &str, new_name: &str) -> ApiResult<()> {
    let new_name = new_name.trim();
    validate_container_name(new_name)?;
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/containers/{}/rename?name={}", enc(id), urlenc(new_name));
    let (status, body) = unix_request(&rt.socket, "POST", &path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("rename HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(())
}

pub async fn update_container_resources(
    state: &AppState,
    runtime_id: &str,
    id: &str,
    memory_limit_bytes: Option<i64>,
    nano_cpus: Option<i64>,
    restart_policy: Option<String>,
) -> ApiResult<()> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let mut payload = serde_json::Map::new();
    if let Some(mem) = memory_limit_bytes {
        payload.insert("Memory".into(), json!(mem));
        // Avoid daemon rejecting Memory > MemorySwap when swap isn't set.
        if mem > 0 {
            payload.insert("MemorySwap".into(), json!(mem.saturating_mul(2)));
        }
    }
    if let Some(nc) = nano_cpus {
        payload.insert("NanoCpus".into(), json!(nc));
    }
    if let Some(rp) = restart_policy {
        let name = rp.trim();
        if !matches!(name, "no" | "always" | "unless-stopped" | "on-failure") {
            return Err(ApiErr::bad("invalid restart policy"));
        }
        payload.insert("RestartPolicy".into(), json!({ "Name": name }));
    }
    let body = serde_json::to_vec(&Value::Object(payload)).map_err(|e| ApiErr::internal(e.to_string()))?;
    let path = format!("/containers/{}/update", enc(id));
    let (status, resp) = unix_request(&rt.socket, "POST", &path, Some(&body)).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("update HTTP {status}: {}", String::from_utf8_lossy(&resp))));
    }
    Ok(())
}

pub async fn pull_image(state: &AppState, runtime_id: &str, image: &str) -> ApiResult<String> {
    let image = image.trim();
    if image.is_empty() {
        return Err(ApiErr::bad("image is required"));
    }
    let rt = resolve_runtime(state, runtime_id).await?;
    let (repo, tag) = crate::collectors::updates::split_pull_ref(image);
    let path = format!("/images/create?fromImage={}&tag={}", urlenc(&repo), urlenc(&tag));
    let (status, body) = unix_request_timeout(&rt.socket, "POST", &path, None, PULL_TIMEOUT)
        .await
        .map_err(ApiErr::internal)?;
    let text = String::from_utf8_lossy(&body).into_owned();
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("pull HTTP {status}: {text}")));
    }
    // Docker returns HTTP 200 with {"errorDetail":...} JSON lines on pull failure!
    for line in text.lines() {
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            if let Some(err) = v.get("error").and_then(|x| x.as_str()) {
                return Err(ApiErr::internal(format!("pull failed: {err}")));
            }
        }
    }
    Ok(text)
}

/// Portainer-style rollback-safe container recreate:
/// inspect -> optional pull -> stop -> rename `-dsd-old-{ts}` -> create with original
/// Config/HostConfig/NetworkingConfig -> reconnect extra networks -> start -> remove old.
/// Rolls back (removes failed new, restores old name, restarts if it was running) on error.
pub async fn recreate_container(
    state: &AppState,
    runtime_id: &str,
    id: &str,
    pull_first: bool,
) -> ApiResult<String> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let (istatus, ibody) = unix_request(&rt.socket, "GET", &format!("/containers/{}/json", enc(id)), None)
        .await
        .map_err(ApiErr::internal)?;
    if istatus == 404 {
        return Err(ApiErr::not_found("container not found"));
    }
    if !(200..300).contains(&istatus) {
        return Err(ApiErr::internal(format!("inspect HTTP {istatus}: {}", String::from_utf8_lossy(&ibody))));
    }
    let old: Value = serde_json::from_slice(&ibody).map_err(|e| ApiErr::internal(e.to_string()))?;
    let old_id = old.get("Id").and_then(|x| x.as_str()).unwrap_or(id).to_string();
    let old_name = old.get("Name").and_then(|x| x.as_str()).unwrap_or("").trim_start_matches('/').to_string();
    if old_name.is_empty() {
        return Err(ApiErr::internal("container has no name".to_string()));
    }
    let was_running = old.pointer("/State/Running").and_then(|x| x.as_bool()).unwrap_or(false);
    let image = old.pointer("/Config/Image").and_then(|x| x.as_str()).unwrap_or("").to_string();

    if pull_first && !image.is_empty() {
        pull_image(state, runtime_id, &image).await?;
    }

    if was_running {
        let _ = unix_request(&rt.socket, "POST", &format!("/containers/{}/stop", enc(&old_id)), None).await;
    }

    let backup_name = format!("{old_name}-dsd-old-{}", now_ts());
    let (rst, rbody) = unix_request(
        &rt.socket,
        "POST",
        &format!("/containers/{}/rename?name={}", enc(&old_id), urlenc(&backup_name)),
        None,
    )
    .await
    .map_err(ApiErr::internal)?;
    if !(200..300).contains(&rst) {
        if was_running {
            let _ = unix_request(&rt.socket, "POST", &format!("/containers/{}/start", enc(&old_id)), None).await;
        }
        return Err(ApiErr::internal(format!("rename backup failed HTTP {rst}: {}", String::from_utf8_lossy(&rbody))));
    }

    // Build create payload from original Config + HostConfig + primary network.
    let mut create_obj = match old.get("Config").and_then(|c| c.as_object()) {
        Some(m) => m.clone(),
        None => serde_json::Map::new(),
    };
    if let Some(hc) = old.get("HostConfig") {
        create_obj.insert("HostConfig".into(), hc.clone());
    }
    let mut extra_nets: Vec<(String, Value)> = Vec::new();
    if let Some(nets) = old.pointer("/NetworkSettings/Networks").and_then(|x| x.as_object()) {
        let mut iter = nets.iter();
        if let Some((first_name, first_cfg)) = iter.next() {
            let mut endpoints = serde_json::Map::new();
            endpoints.insert(first_name.clone(), json!({ "Aliases": first_cfg.get("Aliases").cloned().unwrap_or(json!([])) }));
            create_obj.insert("NetworkingConfig".into(), json!({ "EndpointsConfig": endpoints }));
        }
        for (n, cfg) in iter {
            extra_nets.push((n.clone(), json!({ "Aliases": cfg.get("Aliases").cloned().unwrap_or(json!([])) })));
        }
    }
    let create_body = serde_json::to_vec(&Value::Object(create_obj)).map_err(|e| ApiErr::internal(e.to_string()))?;
    let create_path = format!("/containers/create?name={}", urlenc(&old_name));

    let create_res = unix_request(&rt.socket, "POST", &create_path, Some(&create_body)).await;
    let new_id = match create_res {
        Ok((cst, cbody)) if (200..300).contains(&cst) => {
            let cv: Value = serde_json::from_slice(&cbody).unwrap_or(Value::Null);
            match cv.get("Id").and_then(|x| x.as_str()) {
                Some(nid) => nid.to_string(),
                None => {
                    rollback_recreate(&rt.socket, &old_id, &old_name, None, was_running).await;
                    return Err(ApiErr::internal("create returned no container Id".to_string()));
                }
            }
        }
        Ok((cst, cbody)) => {
            rollback_recreate(&rt.socket, &old_id, &old_name, None, was_running).await;
            return Err(ApiErr::internal(format!("create HTTP {cst}: {}", String::from_utf8_lossy(&cbody))));
        }
        Err(e) => {
            rollback_recreate(&rt.socket, &old_id, &old_name, None, was_running).await;
            return Err(ApiErr::internal(format!("create failed: {e}")));
        }
    };

    for (net_name, ep_cfg) in &extra_nets {
        let body = serde_json::to_vec(&json!({ "Container": new_id, "EndpointConfig": ep_cfg })).unwrap_or_default();
        let _ = unix_request(&rt.socket, "POST", &format!("/networks/{}/connect", enc(net_name)), Some(&body)).await;
    }

    if was_running {
        match unix_request(&rt.socket, "POST", &format!("/containers/{}/start", enc(&new_id)), None).await {
            Ok((sst, _)) if (200..300).contains(&sst) || sst == 304 => {}
            Ok((sst, sbody)) => {
                rollback_recreate(&rt.socket, &old_id, &old_name, Some(&new_id), was_running).await;
                return Err(ApiErr::internal(format!("start new container HTTP {sst}: {}", String::from_utf8_lossy(&sbody))));
            }
            Err(e) => {
                rollback_recreate(&rt.socket, &old_id, &old_name, Some(&new_id), was_running).await;
                return Err(ApiErr::internal(format!("start new container failed: {e}")));
            }
        }
    }

    let _ = unix_request(&rt.socket, "DELETE", &format!("/containers/{}?force=true", enc(&old_id)), None).await;
    Ok(new_id)
}

async fn rollback_recreate(socket: &str, old_id: &str, old_name: &str, new_id: Option<&str>, restart_old: bool) {
    if let Some(nid) = new_id {
        let _ = unix_request(socket, "DELETE", &format!("/containers/{}?force=true", enc(nid)), None).await;
    }
    let _ = unix_request(
        socket,
        "POST",
        &format!("/containers/{}/rename?name={}", enc(old_id), urlenc(old_name)),
        None,
    )
    .await;
    if restart_old {
        let _ = unix_request(socket, "POST", &format!("/containers/{}/start", enc(old_id)), None).await;
    }
}

pub async fn bulk_container_action(
    state: &AppState,
    action: &str,
    targets: Vec<(String, String)>,
    force: bool,
    remove_volumes: bool,
) -> Vec<BulkActionItem> {
    let sem = Arc::new(Semaphore::new(4));
    let futs = targets.into_iter().map(|(runtime_id, id)| {
        let sem = sem.clone();
        let action = action.to_string();
        let state = state.clone();
        async move {
            let _permit = sem.acquire_owned().await.ok();
            let res = if action == "recreate" {
                recreate_container(&state, &runtime_id, &id, true).await.map(|_| ())
            } else {
                container_action_opts(&state, &runtime_id, &id, &action, force, remove_volumes).await
            };
            match res {
                Ok(()) => BulkActionItem { runtime_id, id, ok: true, error: None },
                Err(e) => BulkActionItem { runtime_id, id, ok: false, error: Some(e.0) },
            }
        }
    });
    join_all(futs).await
}

// ---------------- Images ----------------

pub async fn list_images(state: &AppState) -> Vec<ImageInfo> {
    let runtimes = discover_runtimes(state).await;
    let img_futs = runtimes.iter().filter(|r| r.available).cloned().map(|rt| async move {
        let res = unix_request(&rt.socket, "GET", "/images/json", None).await;
        (rt, res)
    });
    // Fetch containers and images concurrently across runtimes instead of sequentially.
    let (img_results, (_, containers, _)) = tokio::join!(
        join_all(img_futs),
        list_containers_with_runtimes(state, false),
    );
    let mut out = Vec::new();
    for (rt, res) in img_results {
        let Ok((status, body)) = res else { continue };
        if !(200..300).contains(&status) {
            continue;
        }
        let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&body) else { continue };
        for v in arr {
            let id = v.get("Id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let repo_tags: Vec<String> = str_vec(v.get("RepoTags"))
                .into_iter()
                .filter(|t| t != "<none>:<none>")
                .collect();
            let repo_digests = str_vec(v.get("RepoDigests"));
            let dangling = repo_tags.is_empty();
            let used_by: Vec<String> = containers
                .iter()
                .filter(|c| c.runtime_id == rt.id && repo_tags.iter().any(|t| t == &c.image || c.image.ends_with(t)))
                .map(|c| c.name.clone())
                .collect();
            let containers_count = v
                .get("Containers")
                .and_then(|x| x.as_i64())
                .filter(|&n| n >= 0)
                .unwrap_or(used_by.len() as i64);
            out.push(ImageInfo {
                id,
                runtime_id: rt.id.clone(),
                engine: rt.engine.clone(),
                owner: rt.owner.clone(),
                repo_tags,
                repo_digests,
                created: v.get("Created").and_then(|x| x.as_i64()).unwrap_or(0),
                size_bytes: v.get("Size").and_then(|x| x.as_u64()).unwrap_or(0),
                containers_count,
                used_by,
                dangling,
            });
        }
    }
    out.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    out
}

pub async fn delete_image(state: &AppState, runtime_id: &str, id: &str, force: bool) -> ApiResult<()> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/images/{}?force={}", enc(id), if force { "true" } else { "false" });
    let (status, body) = unix_request(&rt.socket, "DELETE", &path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("delete image HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(())
}

pub async fn prune_images(state: &AppState, runtime_id: &str, all: bool) -> ApiResult<Value> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = if all {
        "/images/prune?filters=%7B%22dangling%22%3A%5B%22false%22%5D%7D"
    } else {
        "/images/prune"
    };
    let (status, body) = unix_request(&rt.socket, "POST", path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("prune images HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(serde_json::from_slice(&body).unwrap_or_else(|_| json!({})))
}

// ---------------- Volumes ----------------

pub async fn list_volumes(state: &AppState) -> Vec<VolumeInfo> {
    let runtimes = discover_runtimes(state).await;
    let futs = runtimes.into_iter().filter(|r| r.available).map(|rt| async move {
        let res = unix_request(&rt.socket, "GET", "/volumes", None).await;
        (rt, res)
    });
    let mut out = Vec::new();
    for (rt, res) in join_all(futs).await {
        let Ok((status, body)) = res else { continue };
        if !(200..300).contains(&status) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&body) else { continue };
        let Some(arr) = v.get("Volumes").and_then(|x| x.as_array()) else { continue };
        for item in arr {
            let mut labels = BTreeMap::new();
            if let Some(obj) = item.get("Labels").and_then(|x| x.as_object()) {
                for (k, val) in obj {
                    labels.insert(k.clone(), val.as_str().unwrap_or("").to_string());
                }
            }
            out.push(VolumeInfo {
                name: item.get("Name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                runtime_id: rt.id.clone(),
                engine: rt.engine.clone(),
                owner: rt.owner.clone(),
                driver: item.get("Driver").and_then(|x| x.as_str()).unwrap_or("local").to_string(),
                mountpoint: item.get("Mountpoint").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                scope: item.get("Scope").and_then(|x| x.as_str()).unwrap_or("local").to_string(),
                created_at: item.get("CreatedAt").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                labels,
                size_bytes: item.pointer("/UsageData/Size").and_then(|x| x.as_i64()).filter(|&n| n >= 0),
                ref_count: item.pointer("/UsageData/RefCount").and_then(|x| x.as_i64()).filter(|&n| n >= 0),
                used_by: Vec::new(),
            });
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

pub async fn create_volume(state: &AppState, runtime_id: &str, name: &str, driver: Option<&str>) -> ApiResult<Value> {
    let name = name.trim();
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return Err(ApiErr::bad("invalid volume name"));
    }
    let rt = resolve_runtime(state, runtime_id).await?;
    let body = serde_json::to_vec(&json!({ "Name": name, "Driver": driver.unwrap_or("local") })).unwrap_or_default();
    let (status, resp) = unix_request(&rt.socket, "POST", "/volumes/create", Some(&body)).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("create volume HTTP {status}: {}", String::from_utf8_lossy(&resp))));
    }
    Ok(serde_json::from_slice(&resp).unwrap_or_else(|_| json!({ "Name": name })))
}

pub async fn delete_volume(state: &AppState, runtime_id: &str, name: &str, force: bool) -> ApiResult<()> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = format!("/volumes/{}?force={}", enc(name), if force { "true" } else { "false" });
    let (status, body) = unix_request(&rt.socket, "DELETE", &path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("delete volume HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(())
}

pub async fn prune_volumes(state: &AppState, runtime_id: &str) -> ApiResult<Value> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let (status, body) = unix_request(&rt.socket, "POST", "/volumes/prune", None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("prune volumes HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(serde_json::from_slice(&body).unwrap_or_else(|_| json!({})))
}

// ---------------- Networks ----------------

pub async fn list_networks(state: &AppState) -> Vec<ContainerNetworkInfo> {
    let runtimes = discover_runtimes(state).await;
    let futs = runtimes.into_iter().filter(|r| r.available).map(|rt| async move {
        let res = unix_request(&rt.socket, "GET", "/networks", None).await;
        (rt, res)
    });
    let mut out = Vec::new();
    for (rt, res) in join_all(futs).await {
        let Ok((status, body)) = res else { continue };
        if !(200..300).contains(&status) {
            continue;
        }
        let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&body) else { continue };
        for item in arr {
            let name = item.get("Name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let mut subnets = Vec::new();
            let mut gateways = Vec::new();
            if let Some(cfgs) = item.pointer("/IPAM/Config").and_then(|x| x.as_array()) {
                for c in cfgs {
                    if let Some(s) = c.get("Subnet").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                        subnets.push(s.to_string());
                    }
                    if let Some(g) = c.get("Gateway").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                        gateways.push(g.to_string());
                    }
                }
            }
            let mut container_names: Vec<String> = item
                .get("Containers")
                .and_then(|x| x.as_object())
                .map(|m| m.values().filter_map(|c| c.get("Name").and_then(|n| n.as_str()).map(|s| s.to_string())).collect())
                .unwrap_or_default();
            container_names.sort();
            let containers_count = item.get("Containers").and_then(|x| x.as_object()).map(|m| m.len()).unwrap_or(0);
            let is_default = matches!(name.as_str(), "bridge" | "host" | "none" | "podman");
            out.push(ContainerNetworkInfo {
                id: item.get("Id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                name,
                runtime_id: rt.id.clone(),
                engine: rt.engine.clone(),
                owner: rt.owner.clone(),
                driver: item.get("Driver").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                scope: item.get("Scope").and_then(|x| x.as_str()).unwrap_or("local").to_string(),
                internal: item.get("Internal").and_then(|x| x.as_bool()).unwrap_or(false),
                created: item.get("Created").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                subnets,
                gateways,
                containers_count,
                container_names,
                is_default,
            });
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

pub async fn create_network(
    state: &AppState,
    runtime_id: &str,
    name: &str,
    driver: Option<&str>,
    internal: bool,
) -> ApiResult<Value> {
    let name = name.trim();
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return Err(ApiErr::bad("invalid network name"));
    }
    let rt = resolve_runtime(state, runtime_id).await?;
    let body = serde_json::to_vec(&json!({
        "Name": name,
        "Driver": driver.unwrap_or("bridge"),
        "Internal": internal,
    }))
    .unwrap_or_default();
    let (status, resp) = unix_request(&rt.socket, "POST", "/networks/create", Some(&body)).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("create network HTTP {status}: {}", String::from_utf8_lossy(&resp))));
    }
    Ok(serde_json::from_slice(&resp).unwrap_or_else(|_| json!({ "Name": name })))
}

pub async fn delete_network(state: &AppState, runtime_id: &str, id: &str) -> ApiResult<()> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let (status, body) = unix_request(&rt.socket, "DELETE", &format!("/networks/{}", enc(id)), None)
        .await
        .map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("delete network HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(())
}

pub async fn prune_networks(state: &AppState, runtime_id: &str) -> ApiResult<Value> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let (status, body) = unix_request(&rt.socket, "POST", "/networks/prune", None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("prune networks HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(serde_json::from_slice(&body).unwrap_or_else(|_| json!({})))
}

// ---------------- System DF & Prune ----------------

pub async fn system_df(state: &AppState) -> Vec<RuntimeDf> {
    let runtimes = discover_runtimes(state).await;
    let futs = runtimes.into_iter().filter(|r| r.available).map(|rt| async move {
        let res = unix_request(&rt.socket, "GET", "/system/df", None).await;
        (rt, res)
    });
    let mut out = Vec::new();
    for (rt, res) in join_all(futs).await {
        let Ok((status, body)) = res else { continue };
        if !(200..300).contains(&status) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&body) else { continue };
        let imgs = v.get("Images").and_then(|x| x.as_array());
        let (mut img_sz, mut img_rec) = (0u64, 0u64);
        if let Some(arr) = imgs {
            for i in arr {
                let sz = i.get("Size").and_then(|x| x.as_u64()).unwrap_or(0);
                img_sz = img_sz.saturating_add(sz);
                if i.get("Containers").and_then(|x| x.as_i64()).unwrap_or(0) <= 0 {
                    img_rec = img_rec.saturating_add(sz);
                }
            }
        }
        let conts = v.get("Containers").and_then(|x| x.as_array());
        let (mut c_sz, mut c_rec) = (0u64, 0u64);
        if let Some(arr) = conts {
            for c in arr {
                let sz = c.get("SizeRw").and_then(|x| x.as_u64()).unwrap_or(0);
                c_sz = c_sz.saturating_add(sz);
                let state = c.get("State").and_then(|x| x.as_str()).unwrap_or("");
                if !state.eq_ignore_ascii_case("running") && !state.is_empty() {
                    c_rec = c_rec.saturating_add(sz);
                }
            }
        }
        let vols = v.get("Volumes").and_then(|x| x.as_array());
        let (mut v_sz, mut v_rec) = (0u64, 0u64);
        if let Some(arr) = vols {
            for vol in arr {
                let sz = vol.pointer("/UsageData/Size").and_then(|x| x.as_i64()).unwrap_or(0).max(0) as u64;
                v_sz = v_sz.saturating_add(sz);
                if vol.pointer("/UsageData/RefCount").and_then(|x| x.as_i64()).unwrap_or(0) <= 0 {
                    v_rec = v_rec.saturating_add(sz);
                }
            }
        }
        let build_cache_bytes: u64 = v
            .get("BuildCache")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|b| !b.get("InUse").and_then(|x| x.as_bool()).unwrap_or(false))
                    .map(|b| b.get("Size").and_then(|x| x.as_u64()).unwrap_or(0))
                    .sum()
            })
            .unwrap_or(0);
        let total_reclaimable_bytes = img_rec + c_rec + v_rec + build_cache_bytes;
        out.push(RuntimeDf {
            runtime_id: rt.id,
            engine: rt.engine,
            owner: rt.owner,
            images_count: imgs.map(|a| a.len()).unwrap_or(0),
            images_size_bytes: img_sz,
            images_reclaimable_bytes: img_rec,
            containers_count: conts.map(|a| a.len()).unwrap_or(0),
            containers_size_bytes: c_sz,
            containers_reclaimable_bytes: c_rec,
            volumes_count: vols.map(|a| a.len()).unwrap_or(0),
            volumes_size_bytes: v_sz,
            volumes_reclaimable_bytes: v_rec,
            build_cache_bytes,
            total_reclaimable_bytes,
        });
    }
    out
}

pub async fn system_prune(state: &AppState, runtime_id: &str, target: &str, all: bool) -> ApiResult<Value> {
    let rt = resolve_runtime(state, runtime_id).await?;
    let path = match target {
        "containers" => "/containers/prune",
        "images" => {
            if all {
                "/images/prune?filters=%7B%22dangling%22%3A%5B%22false%22%5D%7D"
            } else {
                "/images/prune"
            }
        }
        "volumes" => "/volumes/prune",
        "networks" => "/networks/prune",
        "build" => "/build/prune",
        _ => return Err(ApiErr::bad("unsupported prune target")),
    };
    let (status, body) = unix_request(&rt.socket, "POST", path, None).await.map_err(ApiErr::internal)?;
    if !(200..300).contains(&status) {
        return Err(ApiErr::internal(format!("prune {target} HTTP {status}: {}", String::from_utf8_lossy(&body))));
    }
    Ok(serde_json::from_slice(&body).unwrap_or_else(|_| json!({})))
}

// ---------------- Background /events watcher ----------------

pub async fn run_events_watcher(state: AppState) {
    let mut watched: HashMap<String, tokio::task::JoinHandle<()>> = HashMap::new();
    loop {
        let runtimes = discover_runtimes(&state).await;
        let active_ids: std::collections::HashSet<String> = runtimes
            .iter()
            .filter(|r| r.available)
            .map(|r| r.id.clone())
            .collect();
        watched.retain(|id, handle| {
            if !active_ids.contains(id) || handle.is_finished() {
                handle.abort();
                false
            } else {
                true
            }
        });
        for rt in runtimes.into_iter().filter(|r| r.available) {
            if watched.contains_key(&rt.id) {
                continue;
            }
            let st = state.clone();
            let rt_id = rt.id.clone();
            let sock = rt.socket.clone();
            let handle = tokio::spawn(async move {
                let mut backoff = Duration::from_secs(1);
                loop {
                    match unix_stream(&sock, "GET", "/events", None).await {
                        Ok(mut stream) if (200..300).contains(&stream.status) => {
                            backoff = Duration::from_secs(1);
                            let mut line_buf = String::new();
                            while let Ok(Some(chunk)) = stream.next_chunk().await {
                                line_buf.push_str(&String::from_utf8_lossy(&chunk));
                                while let Some(pos) = line_buf.find('\n') {
                                    let line: String = line_buf.drain(..pos + 1).collect();
                                    let trimmed = line.trim();
                                    if trimmed.is_empty() {
                                        continue;
                                    }
                                    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                                        let kind = v.get("Type").and_then(|x| x.as_str()).unwrap_or("");
                                        let action = v.get("Action").or_else(|| v.get("status")).and_then(|x| x.as_str()).unwrap_or("");
                                        if matches!(kind, "container" | "image" | "volume" | "network" | "pod" | "") && !action.is_empty() {
                                            let ev = json!({
                                                "runtime_id": rt_id,
                                                "type": kind,
                                                "action": action,
                                                "id": v.pointer("/Actor/ID").or_else(|| v.get("id")).and_then(|x| x.as_str()).unwrap_or(""),
                                                "name": v.pointer("/Actor/Attributes/name").and_then(|x| x.as_str()).unwrap_or(""),
                                            });
                                            let _ = st.container_events.send(ev.to_string());
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                }
            });
            watched.insert(rt.id, handle);
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

pub fn enc(s: &str) -> String {
    s.replace('/', "%2F").replace('?', "%3F").replace('#', "%23").replace(' ', "%20")
}

pub fn urlenc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demux_plain_and_framed() {
        assert_eq!(demux_log_stream(b"hello\n"), "hello\n");
        let mut framed = Vec::new();
        framed.push(1u8);
        framed.extend_from_slice(&[0, 0, 0]);
        framed.extend_from_slice(&5u32.to_be_bytes());
        framed.extend_from_slice(b"hello");
        assert_eq!(demux_log_stream(&framed), "hello");
    }

    #[test]
    fn streaming_log_decoder_handles_split_frames_and_streams() {
        let mut dec = LogFrameDecoder::new();
        let mut frame = vec![2u8, 0, 0, 0];
        frame.extend_from_slice(&11u32.to_be_bytes());
        frame.extend_from_slice(b"err message");
        // Split right inside header and payload
        assert!(dec.push(&frame[..5]).is_empty());
        assert!(dec.push(&frame[5..12]).is_empty());
        let out = dec.push(&frame[12..]);
        assert_eq!(out, vec![(2u8, "err message".to_string())]);
    }

    #[test]
    fn split_log_timestamp_parses_rfc3339() {
        assert_eq!(
            split_log_timestamp("2026-12-21T22:55:00.123456Z hello world"),
            (Some("2026-12-21T22:55:00.123456Z"), "hello world")
        );
        assert_eq!(split_log_timestamp("plain log line"), (None, "plain log line"));
    }

    #[test]
    fn chunked_decode() {
        let d = b"5\r\nhello\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(d), b"hello".to_vec());
    }

    #[test]
    fn health_and_exit_code_parsing() {
        assert_eq!(parse_health_from_status("Up 3 hours (healthy)").as_deref(), Some("healthy"));
        assert_eq!(parse_health_from_status("Up 3 hours (unhealthy)").as_deref(), Some("unhealthy"));
        assert_eq!(parse_health_from_status("Up 5 seconds (health: starting)").as_deref(), Some("starting"));
        assert_eq!(parse_health_from_status("Up 3 hours"), None);
        assert_eq!(parse_exit_code_from_status("Exited (137) 2 minutes ago"), Some(137));
        assert_eq!(parse_exit_code_from_status("Exited (0) 5 minutes ago"), Some(0));
    }

    #[test]
    fn compose_paths_take_priority_over_project_names() {
        use crate::compose::container_belongs_to_stack;
        let rt = RuntimeInfo {
            id: "docker-system".into(), engine: "docker".into(), scope: "system".into(),
            owner: "root".into(), uid: Some(0), socket: "/var/run/docker.sock".into(),
            available: true, version: None, error: None,
        };
        let dir = Path::new("/var/lib/dsd/stacks/site-prod");
        let other = Path::new("/var/lib/dsd/stacks/site");
        let mut row = json!({
            "Names": ["/site-web-1"], "State": " Running ", "Status": "Up 5 hours (healthy)",
            "Labels": {
                "com.docker.compose.project": "site",
                "com.docker.compose.project.working_dir": dir,
                "com.docker.compose.project.config_files": dir.join("compose.yaml")
            }
        });
        let c = map_container(&row, &rt, None);
        assert_eq!(c.state, "running");
        assert_eq!(c.health.as_deref(), Some("healthy"));
        assert!(!serde_json::to_string(&c).unwrap().contains("/var/lib/dsd"));
        for (working_dir, files) in [
            (Some(dir), Some("/var/lib/dsd/stacks/site-prod/compose.yaml")),
            (None, Some("/var/lib/dsd/stacks/site-prod/compose.yaml")),
            (Some(dir), Some("base.yaml, compose.yaml")),
            (Some(dir), None),
            (Some(other), Some("/var/lib/dsd/stacks/site-prod/compose.yaml")),
        ] {
            row["Labels"]["com.docker.compose.project.working_dir"] = json!(working_dir);
            row["Labels"]["com.docker.compose.project.config_files"] = json!(files);
            let c = map_container(&row, &rt, None);
            assert!(container_belongs_to_stack(&c, dir));
            assert!(!container_belongs_to_stack(&c, other));
        }
        let podman = RuntimeInfo { engine: "podman".into(), ..rt };
        row["Labels"] = json!({"io.podman.compose.project": "site"});
        let c = map_container(&row, &podman, None);
        assert!(container_belongs_to_stack(&c, other));
        assert!(container_belongs_to_stack(&c, Path::new("/stacks/Site")));
        assert!(!container_belongs_to_stack(&c, dir));
    }

    #[test]
    fn map_container_does_not_fake_stack_from_oci_title() {
        let rt = RuntimeInfo {
            id: "docker-system".into(), engine: "docker".into(), scope: "system".into(),
            owner: "root".into(), uid: Some(0), socket: "/var/run/docker.sock".into(),
            available: true, version: Some("27.0".into()), error: None,
        };
        let v = json!({
            "Id": "abc123",
            "Names": ["/standalone"],
            "Image": "ghcr.io/foo/bar:latest",
            "State": "running",
            "Status": "Up 1 hour (healthy)",
            "Labels": { "org.opencontainers.image.title": "bar-app" }
        });
        let c = map_container(&v, &rt, None);
        assert_eq!(c.stack, None);
        assert_eq!(c.health.as_deref(), Some("healthy"));
    }

    #[test]
    fn stats_normalization_edge_cases() {
        let v = json!({
            "read": "2026-12-21T22:55:00Z",
            "cpu_stats": { "cpu_usage": { "total_usage": 250_000_000 }, "system_cpu_usage": 2_000_000_000, "online_cpus": 4 },
            "precpu_stats": { "cpu_usage": { "total_usage": 150_000_000 }, "system_cpu_usage": 1_000_000_000 },
            "memory_stats": { "usage": 200_000_000, "limit": 1_000_000_000, "stats": { "inactive_file": 50_000_000 } },
            "networks": { "eth0": { "rx_bytes": 100, "tx_bytes": 200 }, "eth1": { "rx_bytes": 300, "tx_bytes": 400 } },
            "blkio_stats": { "io_service_bytes_recursive": [{ "op": "read", "value": 1024 }, { "op": "Write", "value": 2048 }] },
            "pids_stats": { "current": 12 }
        });
        let s = normalize_stats(&v, "docker-env", "abc");
        assert!((s.cpu_pct - 40.0).abs() < 0.01);
        assert_eq!(s.mem_used_bytes, 150_000_000);
        assert!((s.mem_pct - 15.0).abs() < 0.01);
        assert_eq!(s.net_rx_bytes, 400);
        assert_eq!(s.net_tx_bytes, 600);
        assert_eq!(s.blk_read_bytes, 1024);
        assert_eq!(s.blk_write_bytes, 2048);
        assert_eq!(s.pids, 12);
    }

    #[test]
    fn stats_normalization_zero_precpu_does_not_inflate_cpu() {
        // Podman rootless with one-shot=1 returns zeroed precpu_stats and a
        // small non-host system_cpu_usage; dividing cumulative totals would
        // falsely report ~153.5%.
        let v = json!({
            "read": "2026-12-27T12:35:59.929556805+01:00",
            "preread": "0001-01-01T00:00:00Z",
            "cpu_stats": {
                "cpu_usage": { "total_usage": 752_032_757_000u64 },
                "system_cpu_usage": 1_959_868_604_000u64,
                "online_cpus": 4,
                "cpu": 0
            },
            "precpu_stats": {
                "cpu_usage": { "total_usage": 0 },
                "cpu": 0
            }
        });
        let s = normalize_stats(&v, "podman-rootless", "109248b7bd26");
        assert_eq!(s.cpu_pct, 0.0);
    }

    #[test]
    fn refine_cpu_pct_uses_wall_clock_delta_for_podman() {
        let samples = std::sync::Mutex::new(HashMap::new());
        let rt = "podman-rootless";
        let id = "109248b7bd26";
        let v1 = json!({
            "cpu_stats": { "cpu_usage": { "total_usage": 752_000_000_000u64 }, "system_cpu_usage": 1_959_000_000_000u64, "online_cpus": 4, "cpu": 0 },
            "precpu_stats": { "cpu_usage": { "total_usage": 0 }, "cpu": 0 }
        });
        let mut s1 = normalize_stats(&v1, rt, id);
        refine_cpu_pct_with_sample(&samples, &v1, "podman", rt, id, &mut s1);
        assert_eq!(s1.cpu_pct, 0.0);

        // Simulate 1s elapsed and 20ms of CPU used -> 2.0% CPU (1 core = 100%).
        {
            let mut m = samples.lock().unwrap();
            let entry = m.get_mut(&(rt.to_string(), id.to_string())).unwrap();
            entry.1 = std::time::Instant::now() - Duration::from_secs(1);
        }
        let v2 = json!({
            "cpu_stats": { "cpu_usage": { "total_usage": 752_020_000_000u64 }, "system_cpu_usage": 1_959_040_000_000u64, "online_cpus": 4, "cpu": 0 },
            "precpu_stats": { "cpu_usage": { "total_usage": 0 }, "cpu": 0 }
        });
        let mut s2 = normalize_stats(&v2, rt, id);
        refine_cpu_pct_with_sample(&samples, &v2, "podman", rt, id, &mut s2);
        assert!((s2.cpu_pct - 2.0).abs() < 0.25, "expected ~2.0%, got {}", s2.cpu_pct);
    }

    #[test]
    fn port_conflicts_detected_and_own_stack_ignored() {
        let rt = RuntimeInfo {
            id: "docker-env".into(), engine: "docker".into(), scope: "system".into(),
            owner: "root".into(), uid: Some(0), socket: "/s".into(),
            available: true, version: None, error: None,
        };
        let c = map_container(&json!({
            "Id": "1", "Names": ["/web"], "Image": "nginx", "State": "running", "Status": "Up",
            "Ports": [{"PrivatePort": 80, "PublicPort": 8080, "Type": "tcp", "IP": "0.0.0.0"}],
            "Labels": {"com.docker.compose.project": "site"}
        }), &rt, None);
        assert!(!find_port_conflicts(&[c.clone()], Some("docker-env"), &[(8080, "tcp".into())], None).is_empty());
        assert!(find_port_conflicts(&[c], Some("docker-env"), &[(8080, "tcp".into())], Some("site")).is_empty());
    }
}
