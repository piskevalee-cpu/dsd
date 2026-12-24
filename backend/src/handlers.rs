use crate::auth::{self, ApiErr, ApiResult};
use crate::collectors::{self, containers as cont, users as hostusers};
use crate::compose;
use crate::models::*;
use crate::state::AppState;
use crate::util;
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

fn hostname() -> String {
    if let Ok(s) = std::fs::read_to_string("/etc/hostname") {
        let s = s.trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    if let Ok(out) = std::process::Command::new("hostname").output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    "server".into()
}

/// Validate an RFC 1123 hostname: 1..=63 chars of `[a-zA-Z0-9.-]`, starting
/// and ending with an alphanumeric character, with no empty labels
/// (no leading/trailing dot, no `..`, no label starting/ending with `-`).
pub fn validate_hostname(name: &str) -> ApiResult<()> {
    let name = name.trim();
    if name.is_empty() || name.len() > 63 {
        return Err(ApiErr::bad("hostname must be between 1 and 63 characters"));
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return Err(ApiErr::bad("hostname may only contain letters, digits, '.' and '-'"));
    }
    if !name.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
        || !name.chars().last().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
    {
        return Err(ApiErr::bad("hostname must start and end with a letter or digit"));
    }
    if name.contains("..") {
        return Err(ApiErr::bad("hostname must not contain empty labels"));
    }
    for label in name.split('.') {
        if label.is_empty()
            || !label.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !label.ends_with(|c: char| c.is_ascii_alphanumeric())
        {
            return Err(ApiErr::bad("each hostname label must start and end with a letter or digit"));
        }
    }
    Ok(())
}

fn ok_json(v: Value) -> Response { Json(v).into_response() }

// ---------------- Health & Auth ----------------

pub async fn health(State(_state): State<AppState>) -> Response {
    #[derive(serde::Serialize)]
    struct HealthResp {
        status: &'static str,
        version: &'static str,
        hostname: String,
        needs_setup: bool,
    }
    Json(HealthResp {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        hostname: hostname(),
        needs_setup: false,
    }).into_response()
}

#[derive(Deserialize)]
pub struct Creds {
    #[serde(default)]
    pub username: String,
    pub password: String,
}

pub async fn setup(State(state): State<AppState>, Json(b): Json<Creds>) -> ApiResult<Response> {
    if !state.db.needs_setup() {
        return Err(ApiErr::bad("setup already completed"));
    }
    if b.username.trim().is_empty() || b.password.len() < 6 {
        return Err(ApiErr::bad("username required and password must be at least 6 characters"));
    }
    let hash = auth::hash_password(&b.password)?;
    let user = state.db.create_user(b.username.trim(), &hash, "admin")
        .map_err(|e| ApiErr::bad(&e.to_string()))?;
    let token = auth::new_token();
    state.db.create_session(&auth::token_hash(&token), user.id);
    state.db.audit(&user.username, "setup", "");
    let mode = state.auth_mode();
    let mut resp = Json(json!({ "user": user, "auth_mode": mode })).into_response();
    resp.headers_mut().insert(axum::http::header::SET_COOKIE,
        auth::session_cookie_for_mode(&token, &mode).parse().unwrap());
    Ok(resp)
}

pub async fn login(State(state): State<AppState>, Json(b): Json<Creds>) -> ApiResult<Response> {
    let mode = state.auth_mode();
    // Password-only login verifies against the host account DSD is installed on.
    if b.username.trim().is_empty() {
        if b.password.is_empty() {
            return Err(ApiErr("password is required".into(), 400));
        }
        state.verify_sudo_password(&b.password).await
            .map_err(|e| if e.1 == 401 { ApiErr("invalid password".into(), 401) } else { e })?;
        let user = state.ensure_host_user();
        let token = auth::new_token();
        state.db.create_session(&auth::token_hash(&token), user.id);
        state.db.audit(&user.username, "login", "");
        let mut resp = Json(json!({ "user": user, "auth_mode": mode })).into_response();
        resp.headers_mut().insert(axum::http::header::SET_COOKIE,
            auth::session_cookie_for_mode(&token, &mode).parse().unwrap());
        return Ok(resp);
    }
    // Backwards-compatible DB lookup when username is explicitly supplied (e.g. legacy tests).
    let (user, hash) = state.db.get_user_by_name(b.username.trim())
        .ok_or_else(|| ApiErr::unauth())?;
    if !auth::verify_password(&b.password, &hash) {
        return Err(ApiErr("invalid password".into(), 401));
    }
    let token = auth::new_token();
    state.db.create_session(&auth::token_hash(&token), user.id);
    state.db.audit(&user.username, "login", "");
    let mut resp = Json(json!({ "user": user, "auth_mode": mode })).into_response();
    resp.headers_mut().insert(axum::http::header::SET_COOKIE,
        auth::session_cookie_for_mode(&token, &mode).parse().unwrap());
    Ok(resp)
}

pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(tok) = auth::parse_cookie(&headers, "dsd_session") {
        state.db.delete_session(&auth::token_hash(&tok));
    }
    let mut resp = Json(json!({ "ok": true })).into_response();
    resp.headers_mut().insert(axum::http::header::SET_COOKIE, auth::clear_cookie().parse().unwrap());
    resp
}

pub async fn me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    #[derive(serde::Serialize)]
    struct MeResp {
        user: Option<UserInfo>,
        needs_setup: bool,
        auth_mode: String,
        tailscale_auth: bool,
    }
    let user = state.authenticate(&headers);
    let mode = state.auth_mode();
    let ts = state.config.tailscale_auth && headers.contains_key("tailscale-user-login");
    Json(MeResp {
        user,
        needs_setup: false,
        auth_mode: mode,
        tailscale_auth: ts,
    }).into_response()
}

// ---------------- Metrics ----------------

pub async fn metrics_current(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let snap = {
        let cur = state.current.lock().unwrap();
        cur.clone()
    };
    let snap = match snap {
        Some(s) => s,
        None => {
            let mut s = state.sampler.lock().unwrap();
            s.collect()
        }
    };
    Ok(Json(snap).into_response())
}

#[derive(Deserialize)]
pub struct HistoryQuery { pub range: Option<String> }

pub async fn metrics_history(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<HistoryQuery>) -> ApiResult<Response> {
    #[derive(serde::Serialize)]
    struct HistoryResp {
        points: Vec<HistoryPoint>,
    }
    state.require(&headers, "viewer")?;
    let now = now_ts();
    let secs = match q.range.as_deref() {
        Some("24h") => 24 * 3600,
        Some("7d") => 7 * 24 * 3600,
        _ => 3600,
    };
    let points = state.db.metrics_history_downsampled(now - secs, 5000);
    Ok(Json(HistoryResp { points }).into_response())
}

// ---------------- Runtimes & Containers ----------------

#[derive(Deserialize)]
pub struct RefreshQuery { pub refresh: Option<bool> }

pub async fn runtimes(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<RefreshQuery>) -> ApiResult<Response> {
    #[derive(serde::Serialize)]
    struct RuntimesResp { runtimes: Vec<RuntimeInfo> }
    state.require(&headers, "viewer")?;
    let rt = cont::discover_runtimes_opts(&state, q.refresh.unwrap_or(false)).await;
    Ok(Json(RuntimesResp { runtimes: rt }).into_response())
}

pub async fn containers(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<RefreshQuery>) -> ApiResult<Response> {
    #[derive(serde::Serialize)]
    struct HostPort { port: u16, proto: String }
    #[derive(serde::Serialize)]
    struct ContainersResp {
        containers: Vec<ContainerInfo>,
        runtimes: Vec<RuntimeInfo>,
        errors: Vec<String>,
        selinux_enforcing: bool,
        host_ports: Vec<HostPort>,
    }
    state.require(&headers, "viewer")?;
    let (runtimes, list, errors) = cont::list_containers_with_runtimes(&state, q.refresh.unwrap_or(false)).await;
    let host_ports = util::host_listening_ports()
        .into_iter()
        .map(|(port, proto)| HostPort { port, proto })
        .collect();
    Ok(Json(ContainersResp {
        containers: list,
        runtimes,
        errors,
        selinux_enforcing: util::selinux_enforcing(),
        host_ports,
    }).into_response())
}

pub async fn containers_stats(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let stats = cont::all_container_stats(&state).await;
    Ok(ok_json(json!({ "stats": stats })))
}

#[derive(Deserialize)]
pub struct ActionQuery {
    pub force: Option<bool>,
    pub volumes: Option<bool>,
}

pub async fn container_action(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id, action)): Path<(String, String, String)>,
    Query(q): Query<ActionQuery>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let force = q.force.unwrap_or(true);
    let volumes = q.volumes.unwrap_or(false);
    cont::container_action_opts(&state, &runtime_id, &id, &action, force, volumes).await?;
    if let Some(u) = &user { state.db.audit(&u.username, &format!("container-{action}"), &format!("{runtime_id}/{id}")); }
    Ok(ok_json(json!({ "ok": true })))
}

pub async fn container_inspect(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "viewer")?;
    // Redact environment variable values for viewers (only operators/admins see raw secrets).
    let redact_env = user.as_ref().map(|u| u.rank() < 2).unwrap_or(true);
    let info = cont::inspect_container(&state, &runtime_id, &id, redact_env).await?;
    Ok(Json(info).into_response())
}

pub async fn container_stats(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let s = cont::container_stats(&state, &runtime_id, &id).await?;
    Ok(Json(s).into_response())
}

pub async fn container_top(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let top = cont::container_top(&state, &runtime_id, &id).await?;
    Ok(Json(top).into_response())
}

#[derive(Deserialize)]
pub struct RenameBody { pub name: String }

pub async fn container_rename(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
    Json(b): Json<RenameBody>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    cont::rename_container(&state, &runtime_id, &id, &b.name).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "container-rename", &format!("{runtime_id}/{id}->{}", b.name)); }
    Ok(ok_json(json!({ "ok": true, "name": b.name.trim() })))
}

#[derive(Deserialize)]
pub struct RecreateBody { pub pull: Option<bool> }

pub async fn container_recreate(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
    body: Option<Json<RecreateBody>>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let pull = body.and_then(|b| b.pull).unwrap_or(true);
    let new_id = cont::recreate_container(&state, &runtime_id, &id, pull).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "container-recreate", &format!("{runtime_id}/{id}")); }
    Ok(ok_json(json!({ "ok": true, "id": new_id })))
}

pub async fn container_pull(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let info = cont::inspect_container(&state, &runtime_id, &id, true).await?;
    let out = cont::pull_image(&state, &runtime_id, &info.image).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "container-pull", &format!("{runtime_id}/{}", info.image)); }
    Ok(ok_json(json!({ "ok": true, "image": info.image, "output": out })))
}

#[derive(Deserialize)]
pub struct UpdateResourcesBody {
    pub memory_limit_bytes: Option<i64>,
    pub nano_cpus: Option<i64>,
    pub restart_policy: Option<String>,
}

pub async fn container_update_resources(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
    Json(b): Json<UpdateResourcesBody>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    cont::update_container_resources(&state, &runtime_id, &id, b.memory_limit_bytes, b.nano_cpus, b.restart_policy).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "container-update-resources", &format!("{runtime_id}/{id}")); }
    Ok(ok_json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct BulkTarget { pub runtime_id: String, pub id: String }

#[derive(Deserialize)]
pub struct BulkActionBody {
    pub action: String,
    pub targets: Vec<BulkTarget>,
    pub force: Option<bool>,
    pub volumes: Option<bool>,
}

pub async fn containers_bulk(
    State(state): State<AppState>, headers: HeaderMap,
    Json(b): Json<BulkActionBody>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    if !matches!(b.action.as_str(), "start" | "stop" | "restart" | "pause" | "unpause" | "kill" | "remove" | "recreate") {
        return Err(ApiErr::bad("unsupported bulk action"));
    }
    let targets: Vec<(String, String)> = b.targets.into_iter().map(|t| (t.runtime_id, t.id)).collect();
    let results = cont::bulk_container_action(&state, &b.action, targets, b.force.unwrap_or(true), b.volumes.unwrap_or(false)).await;
    if let Some(u) = &user {
        state.db.audit(&u.username, &format!("container-bulk-{}", b.action), &format!("{} targets", results.len()));
    }
    let ok_count = results.iter().filter(|r| r.ok).count();
    let fail_count = results.len() - ok_count;
    Ok(ok_json(json!({ "ok": fail_count == 0, "ok_count": ok_count, "fail_count": fail_count, "results": results })))
}

// ---------------- Images, Volumes, Networks, System DF ----------------

pub async fn images_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "images": cont::list_images(&state).await })))
}

#[derive(Deserialize)]
pub struct PullImageBody { pub runtime_id: String, pub image: String }

pub async fn images_pull(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<PullImageBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let out = cont::pull_image(&state, &b.runtime_id, &b.image).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "image-pull", &format!("{}/{}", b.runtime_id, b.image)); }
    Ok(ok_json(json!({ "ok": true, "image": b.image, "output": out })))
}

pub async fn image_delete(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
    Query(q): Query<ActionQuery>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    cont::delete_image(&state, &runtime_id, &id, q.force.unwrap_or(false)).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "image-delete", &format!("{runtime_id}/{id}")); }
    Ok(ok_json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct PruneBody { pub runtime_id: String, pub all: Option<bool>, pub target: Option<String> }

pub async fn images_prune(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<PruneBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let res = cont::prune_images(&state, &b.runtime_id, b.all.unwrap_or(false)).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "image-prune", &b.runtime_id); }
    Ok(ok_json(json!({ "ok": true, "result": res })))
}

pub async fn volumes_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "volumes": cont::list_volumes(&state).await })))
}

#[derive(Deserialize)]
pub struct VolumeCreateBody { pub runtime_id: String, pub name: String, pub driver: Option<String> }

pub async fn volume_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<VolumeCreateBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let res = cont::create_volume(&state, &b.runtime_id, &b.name, b.driver.as_deref()).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "volume-create", &format!("{}/{}", b.runtime_id, b.name)); }
    Ok(ok_json(json!({ "ok": true, "volume": res })))
}

pub async fn volume_delete(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, name)): Path<(String, String)>,
    Query(q): Query<ActionQuery>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    cont::delete_volume(&state, &runtime_id, &name, q.force.unwrap_or(false)).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "volume-delete", &format!("{runtime_id}/{name}")); }
    Ok(ok_json(json!({ "ok": true })))
}

pub async fn volumes_prune(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<PruneBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let res = cont::prune_volumes(&state, &b.runtime_id).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "volume-prune", &b.runtime_id); }
    Ok(ok_json(json!({ "ok": true, "result": res })))
}

pub async fn networks_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "networks": cont::list_networks(&state).await })))
}

#[derive(Deserialize)]
pub struct NetworkCreateBody { pub runtime_id: String, pub name: String, pub driver: Option<String>, pub internal: Option<bool> }

pub async fn network_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<NetworkCreateBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let res = cont::create_network(&state, &b.runtime_id, &b.name, b.driver.as_deref(), b.internal.unwrap_or(false)).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "network-create", &format!("{}/{}", b.runtime_id, b.name)); }
    Ok(ok_json(json!({ "ok": true, "network": res })))
}

pub async fn network_delete(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    cont::delete_network(&state, &runtime_id, &id).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "network-delete", &format!("{runtime_id}/{id}")); }
    Ok(ok_json(json!({ "ok": true })))
}

pub async fn networks_prune(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<PruneBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let res = cont::prune_networks(&state, &b.runtime_id).await?;
    if let Some(u) = &user { state.db.audit(&u.username, "network-prune", &b.runtime_id); }
    Ok(ok_json(json!({ "ok": true, "result": res })))
}

pub async fn system_df(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "runtimes": cont::system_df(&state).await })))
}

pub async fn system_prune(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<PruneBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let target = b.target.as_deref().unwrap_or("images");
    let res = cont::system_prune(&state, &b.runtime_id, target, b.all.unwrap_or(false)).await?;
    if let Some(u) = &user { state.db.audit(&u.username, &format!("system-prune-{target}"), &b.runtime_id); }
    Ok(ok_json(json!({ "ok": true, "result": res })))
}

#[derive(Deserialize)]
pub struct TailQuery { pub tail: Option<usize> }

pub async fn container_logs(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, id)): Path<(String, String)>,
    Query(q): Query<TailQuery>,
) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let lines = cont::container_logs(&state, &runtime_id, &id, q.tail.unwrap_or(200)).await?;
    Ok(ok_json(json!({ "lines": lines })))
}

// ---------------- Stacks ----------------

pub async fn stacks(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let list = compose::list_stacks(&state).await;
    Ok(ok_json(json!({ "stacks": list })))
}

#[derive(Deserialize)]
pub struct StackCreate {
    pub name: String,
    pub engine: Option<String>,
    pub owner: Option<String>,
    pub compose_yaml: String,
    pub deploy: Option<bool>,
}

pub async fn create_stack(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<StackCreate>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let engine = b.engine.clone().unwrap_or_else(|| "docker".into());
    let owner = b.owner.clone().filter(|s| !s.is_empty())
        .unwrap_or_else(|| if util::is_root() || util::current_uid() == 0 { "root".into() } else { util::parse_passwd().into_iter().find(|e| e.uid == util::current_uid()).map(|e| e.username).unwrap_or_else(|| "root".into()) });
    let dir = compose::save_stack(&state, &b.name, &engine, &owner, &b.compose_yaml)?;
    let (out, deployed) = if b.deploy.unwrap_or(false) {
        let (o, ok) = compose::compose_cmd_status(&state, &dir, &engine, &owner, &["up", "-d"]).await;
        (o, ok)
    } else {
        (String::new(), false)
    };
    if let Some(u) = &user { state.db.audit(&u.username, "stack-create", &b.name); }
    let list = compose::list_stacks(&state).await;
    let created = list.into_iter().find(|s| s.name == b.name);
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "deployed": deployed, "output": out, "stack": created }))).into_response())
}

#[derive(Deserialize)]
pub struct StackUpdate {
    pub compose_yaml: String,
    pub engine: Option<String>,
    pub redeploy: Option<bool>,
}

pub async fn update_stack(
    State(state): State<AppState>, headers: HeaderMap,
    Path(name): Path<String>, Json(b): Json<StackUpdate>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let dir = compose::stack_dir(&state, &name);
    if !dir.exists() { return Err(ApiErr::not_found("stack not found")); }
    let meta = compose::read_meta(&dir);
    let engine = b.engine.clone().unwrap_or(meta.engine.clone());
    compose::save_stack(&state, &name, &engine, &meta.owner, &b.compose_yaml)?;
    let (out, deployed) = if b.redeploy.unwrap_or(false) {
        let _ = compose::compose_cmd(&state, &dir, &engine, &meta.owner, &["pull"]).await;
        compose::compose_cmd_status(&state, &dir, &engine, &meta.owner, &["up", "-d"]).await
    } else {
        (String::new(), false)
    };
    if let Some(u) = &user { state.db.audit(&u.username, "stack-update", &name); }
    Ok(ok_json(json!({ "ok": true, "deployed": deployed, "output": out })))
}

#[derive(Deserialize)]
pub struct StackDeleteQuery { #[serde(default)] pub remove_files: compose::RemoveFiles }

pub async fn delete_stack(
    State(state): State<AppState>, headers: HeaderMap,
    Path(name): Path<String>, Query(q): Query<StackDeleteQuery>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let target = format!("{name}?remove_files={}", q.remove_files.as_str());
    let result = compose::delete_stack(&state, &name, q.remove_files).await;
    match &result {
        Ok(_) => {
            if let Some(u) = &user { state.db.audit(&u.username, "stack-delete", &target); }
        }
        Err(_) => {
            if let Some(u) = &user { state.db.audit(&u.username, "stack-delete-failed", &target); }
        }
    }
    let warning = result?;
    let mut body = json!({ "ok": true });
    if let Some(warning) = warning { body["warning"] = json!(warning); }
    Ok(ok_json(body))
}

#[derive(Deserialize)]
pub struct StackActionQuery { pub service: Option<String> }

pub async fn stack_action(
    State(state): State<AppState>, headers: HeaderMap,
    Path((name, action)): Path<(String, String)>,
    Query(q): Query<StackActionQuery>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let (output, ok) = compose::stack_action(&state, &name, &action, q.service.as_deref()).await?;
    if let Some(u) = &user {
        state.db.audit(&u.username, &format!("stack-{action}"), &name);
    }
    Ok(ok_json(json!({ "ok": ok, "output": output })))
}

pub async fn stack_env_get(
    State(state): State<AppState>, headers: HeaderMap,
    Path(name): Path<String>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "viewer")?;
    let redact = user.as_ref().map(|u| u.rank() < 2).unwrap_or(true);
    let content = compose::read_env(&state, &name, redact)?;
    Ok(ok_json(json!({ "content": content, "redacted": redact })))
}

#[derive(Deserialize)]
pub struct StackEnvBody { pub content: String }

pub async fn stack_env_put(
    State(state): State<AppState>, headers: HeaderMap,
    Path(name): Path<String>,
    Json(b): Json<StackEnvBody>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    compose::write_env(&state, &name, &b.content)?;
    if let Some(u) = &user {
        state.db.audit(&u.username, "stack-env-update", &name);
    }
    Ok(ok_json(json!({ "ok": true })))
}

// ---------------- App Store ----------------

pub async fn appstore_catalog(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "apps": collectors::appstore::catalog() })))
}

#[derive(Deserialize)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub page: Option<u32>,
    pub size: Option<u32>,
    pub category: Option<String>,
    pub official: Option<bool>,
    pub verified: Option<bool>,
    pub refresh: Option<String>,
}

const HUB_CACHE_MAX_ENTRIES: usize = 128;
const HUB_SEARCH_TTL_SECS: u64 = 300;
const HUB_REPO_TTL_SECS: u64 = 600;

struct HubCacheEntry {
    body: String,
    stored_at: std::time::Instant,
}

fn hub_cache_get(
    store: &std::sync::Mutex<HashMap<String, HubCacheEntry>>,
    key: &str,
    ttl_secs: u64,
) -> Option<String> {
    let map = store.lock().ok()?;
    let entry = map.get(key)?;
    if entry.stored_at.elapsed().as_secs() < ttl_secs {
        Some(entry.body.clone())
    } else {
        None
    }
}

fn hub_cache_put(
    store: &std::sync::Mutex<HashMap<String, HubCacheEntry>>,
    key: String,
    body: String,
) {
    if let Ok(mut map) = store.lock() {
        if map.len() >= HUB_CACHE_MAX_ENTRIES && !map.contains_key(&key) {
            if let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, v)| v.stored_at)
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }
        map.insert(
            key,
            HubCacheEntry {
                body,
                stored_at: std::time::Instant::now(),
            },
        );
    }
}

fn hub_search_cache() -> &'static std::sync::Mutex<HashMap<String, HubCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, HubCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn hub_repo_cache() -> &'static std::sync::Mutex<HashMap<String, HubCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, HubCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn hub_tags_cache() -> &'static std::sync::Mutex<HashMap<String, HubCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, HubCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn hub_inspect_cache() -> &'static std::sync::Mutex<HashMap<String, HubCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, HubCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn hub_github_cache() -> &'static std::sync::Mutex<HashMap<String, HubCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, HubCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn cached_json_response(body: String) -> Response {
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response()
}

fn parse_pull_label(s: &str) -> u64 {
    let trimmed = s.trim().trim_end_matches('+').to_uppercase();
    if let Some(n) = trimmed.strip_suffix('B') {
        (n.parse::<f64>().unwrap_or(0.0) * 1_000_000_000.0) as u64
    } else if let Some(n) = trimmed.strip_suffix('M') {
        (n.parse::<f64>().unwrap_or(0.0) * 1_000_000.0) as u64
    } else if let Some(n) = trimmed.strip_suffix('K') {
        (n.parse::<f64>().unwrap_or(0.0) * 1_000.0) as u64
    } else {
        trimmed.parse::<u64>().unwrap_or(0)
    }
}

pub async fn appstore_search(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<SearchQuery>) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let query = q.q.unwrap_or_default().trim().to_string();
    let page = q.page.unwrap_or(1).max(1);
    let page_size = q.size.unwrap_or(24).clamp(1, 50);
    let from = (page - 1) * page_size;
    let force_refresh = matches!(q.refresh.as_deref(), Some("1") | Some("true"));

    let mut params = vec![
        format!("from={from}"),
        format!("size={page_size}"),
        "operating_systems=linux".to_string(),
    ];
    if !query.is_empty() {
        params.push(format!("query={}", urlencode(&query)));
    }
    if let Some(cat) = q.category.as_deref().map(str::trim).filter(|c| !c.is_empty() && !c.eq_ignore_ascii_case("all")) {
        params.push(format!("categories={}", urlencode(cat)));
    }
    let mut badges = Vec::new();
    if q.official.unwrap_or(false) { badges.push("official"); }
    if q.verified.unwrap_or(false) { badges.push("verified_publisher"); }
    if !badges.is_empty() {
        params.push(format!("badges={}", urlencode(&badges.join(","))));
    }

    let url = format!("https://hub.docker.com/api/search/v3/catalog/search?{}", params.join("&"));
    if !force_refresh {
        if let Some(hit) = hub_cache_get(hub_search_cache(), &url, HUB_SEARCH_TTL_SECS) {
            return Ok(cached_json_response(hit));
        }
    }

    #[derive(serde::Serialize)]
    struct HubItem<'a> {
        name: &'a str,
        publisher: &'a str,
        description: &'a str,
        logo_url: Option<&'a str>,
        star_count: u64,
        pull_count: u64,
        pull_count_label: Option<&'a str>,
        is_official: bool,
        is_verified: bool,
        is_open_source: bool,
        is_automated: bool,
        categories: Vec<&'a str>,
        architectures: Vec<&'a str>,
        updated_at: Option<&'a Value>,
    }
    #[derive(serde::Serialize)]
    struct HubSearchResp<'a> {
        total: u64,
        page: u32,
        page_size: u32,
        results: Vec<HubItem<'a>>,
    }

    let resp = state.http.get(&url).send().await.map_err(|e| ApiErr::internal(format!("docker hub search failed: {e}")))?;
    let v: Value = resp.json().await.map_err(|e| ApiErr::internal(e.to_string()))?;
    let total = v.get("total").and_then(|x| x.as_u64()).unwrap_or(0);
    let mut results = Vec::new();
    if let Some(arr) = v.get("results").and_then(|x| x.as_array()) {
        results.reserve(arr.len());
        for r in arr {
            let slug = r.get("slug").and_then(|x| x.as_str())
                .or_else(|| r.get("name").and_then(|x| x.as_str()))
                .unwrap_or("");
            let source = r.get("source").and_then(|x| x.as_str()).unwrap_or("");
            let rate_plan = r.get("rate_plans").and_then(|x| x.as_array()).and_then(|a| a.first());
            let repo0 = rate_plan.and_then(|rp| rp.get("repositories")).and_then(|x| x.as_array()).and_then(|a| a.first());
            let pull_label = repo0.and_then(|x| x.get("pull_count")).and_then(|x| x.as_str()).unwrap_or("");
            let pull_num = if !pull_label.is_empty() {
                parse_pull_label(pull_label)
            } else {
                repo0.and_then(|x| x.get("pull_count")).and_then(|x| x.as_u64()).unwrap_or(0)
            };
            let logo_url = r.get("logo_url")
                .and_then(|l| l.get("large").or_else(|| l.get("small")))
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty());
            let categories: Vec<&str> = r.get("categories")
                .and_then(|x| x.as_array())
                .map(|a| a.iter().filter_map(|c| c.get("name").and_then(|n| n.as_str())).collect())
                .unwrap_or_default();
            let architectures: Vec<&str> = rate_plan
                .and_then(|rp| rp.get("architectures"))
                .and_then(|x| x.as_array())
                .map(|a| a.iter().filter_map(|c| c.get("name").and_then(|n| n.as_str())).filter(|s| *s != "unknown").collect())
                .unwrap_or_default();
            let is_official = source == "official" || repo0.and_then(|x| x.get("is_official")).and_then(|x| x.as_bool()).unwrap_or(false);
            let is_verified = source == "verified_publisher";
            let is_open_source = source == "open_source";
            results.push(HubItem {
                name: slug,
                publisher: r.get("publisher").and_then(|p| p.get("name")).and_then(|x| x.as_str()).unwrap_or(""),
                description: r.get("short_description").and_then(|x| x.as_str()).unwrap_or("").trim(),
                logo_url,
                star_count: r.get("star_count").and_then(|x| x.as_u64()).unwrap_or(0),
                pull_count: pull_num,
                pull_count_label: if pull_label.is_empty() { None } else { Some(pull_label) },
                is_official,
                is_verified,
                is_open_source,
                is_automated: repo0.and_then(|x| x.get("is_automated")).and_then(|x| x.as_bool()).unwrap_or(false),
                categories,
                architectures,
                updated_at: r.get("updated_at"),
            });
        }
    }
    // De-prioritize Docker Hardened Images (dhi/*), which require auth on dhi.io,
    // so official/public images aren't buried below gated entries.
    results.sort_by_key(|item| item.name.starts_with("dhi/"));
    let body = serde_json::to_string(&HubSearchResp { total, page, page_size, results })
        .map_err(|e| ApiErr::internal(e.to_string()))?;
    hub_cache_put(hub_search_cache(), url, body.clone());
    Ok(cached_json_response(body))
}

pub async fn appstore_repo(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<TagsQuery>) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let repo_raw = q.repo.unwrap_or_default().trim().to_string();
    if repo_raw.is_empty() { return Err(ApiErr::bad("repo parameter required")); }
    if let Some(hit) = hub_cache_get(hub_repo_cache(), &repo_raw, HUB_REPO_TTL_SECS) {
        return Ok(cached_json_response(hit));
    }
    let (ns, name) = if let Some((n, r)) = repo_raw.split_once('/') { (n, r) } else { ("library", repo_raw.as_str()) };
    let url = format!("https://hub.docker.com/v2/repositories/{ns}/{name}/");
    let resp = state.http.get(&url).send().await.map_err(|e| ApiErr::internal(format!("docker hub repo fetch failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(ApiErr::not_found("No README/details available for this repository on Docker Hub (some namespaces, e.g. dhi/*, are not exposed by the Hub repository API)"));
    }
    let v: Value = resp.json().await.map_err(|e| ApiErr::internal(e.to_string()))?;
    let hub_url = if ns == "library" {
        format!("https://hub.docker.com/_/{name}")
    } else {
        format!("https://hub.docker.com/r/{ns}/{name}")
    };
    #[derive(serde::Serialize)]
    struct HubRepoResp<'a> {
        name: &'a str,
        namespace: &'a str,
        description: &'a str,
        full_description: &'a str,
        star_count: u64,
        pull_count: u64,
        last_updated: Option<&'a Value>,
        hub_url: &'a str,
    }
    let body = serde_json::to_string(&HubRepoResp {
        name: &repo_raw,
        namespace: ns,
        description: v.get("description").and_then(|x| x.as_str()).unwrap_or(""),
        full_description: v.get("full_description").and_then(|x| x.as_str()).unwrap_or(""),
        star_count: v.get("star_count").and_then(|x| x.as_u64()).unwrap_or(0),
        pull_count: v.get("pull_count").and_then(|x| x.as_u64()).unwrap_or(0),
        last_updated: v.get("last_updated"),
        hub_url: &hub_url,
    }).map_err(|e| ApiErr::internal(e.to_string()))?;
    hub_cache_put(hub_repo_cache(), repo_raw, body.clone());
    Ok(cached_json_response(body))
}

#[derive(Deserialize)]
pub struct TagsQuery { pub repo: Option<String> }

pub async fn appstore_tags(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<TagsQuery>) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let repo_raw = q.repo.unwrap_or_default().trim().to_string();
    if repo_raw.is_empty() { return Err(ApiErr::bad("repo parameter required")); }
    let stripped = repo_raw.strip_prefix("docker.io/").unwrap_or(&repo_raw);
    let first = stripped.split('/').next().unwrap_or("");
    if stripped.contains('/') && (first.contains('.') || first.contains(':') || first == "localhost") {
        // Non-Docker-Hub OCI registries (ghcr.io, lscr.io, quay.io): query OCI v2 /tags/list.
        if let Some(hit) = hub_cache_get(hub_tags_cache(), stripped, HUB_SEARCH_TTL_SECS) {
            return Ok(cached_json_response(hit));
        }
        let oci_tags = collectors::appstore::fetch_oci_tags(&state.http, stripped).await;
        let tags: Vec<Value> = oci_tags.into_iter().map(|name| json!({ "name": name, "last_updated": null, "full_size": null })).collect();
        let body = serde_json::to_string(&json!({ "tags": tags })).map_err(|e| ApiErr::internal(e.to_string()))?;
        hub_cache_put(hub_tags_cache(), stripped.to_string(), body.clone());
        return Ok(cached_json_response(body));
    }
    let repo = if stripped.contains('/') { stripped.to_string() } else { format!("library/{stripped}") };
    if let Some(hit) = hub_cache_get(hub_tags_cache(), &repo, HUB_SEARCH_TTL_SECS) {
        return Ok(cached_json_response(hit));
    }
    let url = format!("https://hub.docker.com/v2/repositories/{}/tags/?page_size=50", repo);
    let latest_url = format!("https://hub.docker.com/v2/repositories/{}/tags/?name=latest&page_size=1", repo);
    // Fetch page 1 and `latest` concurrently so `latest` pinning adds zero extra RTT.
    let (resp_res, latest_res) = tokio::join!(
        state.http.get(&url).send(),
        state.http.get(&latest_url).send()
    );
    let resp = resp_res.map_err(|e| ApiErr::internal(format!("docker hub tags failed: {e}")))?;
    if !resp.status().is_success() {
        return Ok(ok_json(json!({ "tags": [] })));
    }
    let v: Value = resp.json().await.map_err(|e| ApiErr::internal(e.to_string()))?;
    let mut tags = Vec::new();
    if let Some(arr) = v.get("results").and_then(|x| x.as_array()) {
        for t in arr {
            tags.push(json!({
                "name": t.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                "last_updated": t.get("last_updated"),
                "full_size": t.get("full_size"),
            }));
        }
    }
    if !tags.iter().any(|t| t.get("name").and_then(|n| n.as_str()) == Some("latest")) {
        if let Ok(latest_resp) = latest_res {
            if latest_resp.status().is_success() {
                if let Ok(lv) = latest_resp.json::<Value>().await {
                    if let Some(first) = lv.get("results").and_then(|x| x.as_array()).and_then(|a| a.first()) {
                        tags.insert(0, json!({
                            "name": first.get("name").and_then(|x| x.as_str()).unwrap_or("latest"),
                            "last_updated": first.get("last_updated"),
                            "full_size": first.get("full_size"),
                        }));
                    }
                }
            }
        }
    }
    let body = serde_json::to_string(&json!({ "tags": tags }))
        .map_err(|e| ApiErr::internal(e.to_string()))?;
    hub_cache_put(hub_tags_cache(), repo, body.clone());
    Ok(cached_json_response(body))
}

#[derive(Deserialize)]
pub struct InspectImageQuery {
    pub image: Option<String>,
    pub tag: Option<String>,
}

pub async fn appstore_inspect(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<InspectImageQuery>) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let image = q.image.unwrap_or_default().trim().to_string();
    if image.is_empty() {
        return Err(ApiErr::bad("image parameter required"));
    }
    let tag = q.tag.unwrap_or_else(|| "latest".into()).trim().to_string();
    let cache_key = format!("{image}:{tag}");
    if let Some(hit) = hub_cache_get(hub_inspect_cache(), &cache_key, HUB_REPO_TTL_SECS) {
        return Ok(cached_json_response(hit));
    }
    let result = collectors::appstore::inspect_image(&state.http, &image, &tag).await;
    let body = serde_json::to_string(&result).map_err(|e| ApiErr::internal(e.to_string()))?;
    hub_cache_put(hub_inspect_cache(), cache_key, body.clone());
    Ok(cached_json_response(body))
}

#[derive(Deserialize)]
pub struct GitHubResolveQuery {
    pub url: Option<String>,
    pub refresh: Option<String>,
}

pub async fn appstore_github(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<GitHubResolveQuery>) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let url = q.url.unwrap_or_default().trim().to_string();
    if url.is_empty() {
        return Err(ApiErr::bad("url parameter required"));
    }
    let force_refresh = matches!(q.refresh.as_deref(), Some("1") | Some("true"));
    if !force_refresh {
        if let Some(hit) = hub_cache_get(hub_github_cache(), &url, HUB_SEARCH_TTL_SECS) {
            return Ok(cached_json_response(hit));
        }
    }
    let res = collectors::appstore::resolve_github_source(&state.http, &url)
        .await
        .map_err(|e| ApiErr::bad(&e))?;
    let body = serde_json::to_string(&res).map_err(|e| ApiErr::internal(e.to_string()))?;
    hub_cache_put(hub_github_cache(), url, body.clone());
    Ok(cached_json_response(body))
}

#[derive(Deserialize, Clone)]
pub struct AppDeploy {
    pub name: String,
    pub image: String,
    pub tag: Option<String>,
    pub engine: Option<String>,
    pub owner: Option<String>,
    pub ports: Option<Vec<PortMapping>>,
    pub volumes: Option<Vec<VolumeMapping>>,
    pub env: Option<Vec<EnvVar>>,
    pub restart_policy: Option<String>,
    /// Optional multi-service compose.yaml (e.g. curated stack template like Immich).
    pub compose_yaml: Option<String>,
    /// Optional `.env` contents written beside `compose.yaml`.
    pub env_file: Option<String>,
}

fn prepare_deploy_stack(state: &AppState, b: &AppDeploy) -> ApiResult<(std::path::PathBuf, String, String, String)> {
    let engine = b.engine.clone().unwrap_or_else(|| "podman".into());
    let owner = b.owner.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "root".into());
    let selinux = util::selinux_enforcing();
    let yaml = if let Some(custom_yaml) = b.compose_yaml.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        compose::apply_selinux_to_compose_yaml(custom_yaml, selinux)
    } else {
        let tag = b.tag.clone().unwrap_or_else(|| "latest".into());
        let image = if b.image.contains(':') && !b.image.rsplit('/').next().map(|s| s.contains(':')).unwrap_or(false) {
            format!("{}:{}", b.image.trim_end_matches(':'), tag)
        } else if b.image.contains(':') {
            b.image.clone()
        } else {
            format!("{}:{}", b.image, tag)
        };
        compose::generate_compose_yaml_with_opts(
            &b.name,
            &image,
            b.ports.as_deref().unwrap_or(&[]),
            b.volumes.as_deref().unwrap_or(&[]),
            b.env.as_deref().unwrap_or(&[]),
            b.restart_policy.as_deref().unwrap_or("unless-stopped"),
            selinux,
        )
    };
    let dir = compose::save_stack(state, &b.name, &engine, &owner, &yaml)?;
    if let Some(env_raw) = b.env_file.as_deref().filter(|s| !s.trim().is_empty()) {
        compose::write_env(state, &b.name, env_raw)?;
    }
    Ok((dir, engine, owner, yaml))
}

#[derive(serde::Serialize)]
struct DeployedContainerCheck {
    id: String,
    runtime_id: String,
    name: String,
    state: String,
    status: String,
    exit_code: Option<i64>,
    restart_count: i64,
    ports: Vec<String>,
    crashed: bool,
}

struct DeployVerifyOutcome {
    crashed: bool,
    containers: Vec<DeployedContainerCheck>,
    logs: Vec<String>,
    hints: Vec<String>,
}

async fn verify_deployed_stack(state: &AppState, stack_name: &str) -> DeployVerifyOutcome {
    // Allow container entrypoints to initialize or fail fast before inspecting.
    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
    let all = cont::list_containers(state).await;
    let dir = compose::stack_dir(state, stack_name);
    let dir = std::path::absolute(&dir).unwrap_or(dir);
    let meta = compose::read_meta(&dir);
    let mine: Vec<ContainerInfo> = all
        .into_iter()
        .filter(|c| c.engine == meta.engine && compose::container_belongs_to_stack(c, &dir))
        .collect();
    let mut checks = Vec::new();
    let mut crashed_any = false;
    let mut collected_logs = Vec::new();
    for c in mine {
        let insp = cont::inspect_container(state, &c.runtime_id, &c.id, true).await.ok();
        let restart_count = insp.as_ref().map(|i| i.restart_count).unwrap_or(0);
        let exit_code = c.exit_code.or_else(|| insp.as_ref().map(|i| i.exit_code));
        let is_running = c.state.eq_ignore_ascii_case("running")
            && insp.as_ref().map(|i| i.running && !i.restarting).unwrap_or(true);
        let crashed = !is_running || restart_count > 0 || (exit_code.unwrap_or(0) != 0 && !is_running);
        if crashed {
            crashed_any = true;
            if let Ok(lines) = cont::container_logs(state, &c.runtime_id, &c.id, 30).await {
                if !lines.is_empty() {
                    collected_logs.push(format!("--- {} ---", c.name));
                    collected_logs.extend(lines);
                }
            }
        }
        checks.push(DeployedContainerCheck {
            id: c.id,
            runtime_id: c.runtime_id,
            name: c.name,
            state: c.state,
            status: c.status,
            exit_code,
            restart_count,
            ports: c.ports,
            crashed,
        });
    }
    let hints = if crashed_any {
        collectors::appstore::diagnose_startup_logs(&collected_logs)
    } else {
        Vec::new()
    };
    DeployVerifyOutcome {
        crashed: crashed_any,
        containers: checks,
        logs: collected_logs,
        hints,
    }
}

pub async fn appstore_deploy(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<AppDeploy>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let (dir, engine, owner, yaml) = prepare_deploy_stack(&state, &b)?;
    let (out, deployed) = compose::compose_cmd_status(&state, &dir, &engine, &owner, &["up", "-d"]).await;
    if let Some(u) = &user { state.db.audit(&u.username, "appstore-deploy", &b.name); }
    if !deployed {
        let hints = collectors::appstore::diagnose_startup_logs(&[out.clone()]);
        return Ok(ok_json(json!({
            "ok": false,
            "deployed": false,
            "saved": true,
            "crashed": false,
            "compose_yaml": yaml,
            "output": out,
            "hints": hints,
        })));
    }
    let verify = verify_deployed_stack(&state, &b.name).await;
    Ok(ok_json(json!({
        "ok": !verify.crashed,
        "deployed": true,
        "saved": true,
        "crashed": verify.crashed,
        "compose_yaml": yaml,
        "output": out,
        "containers": verify.containers,
        "logs": verify.logs,
        "hints": verify.hints,
    })))
}

async fn push_deploy_event(state: &AppState, job_id: &str, event: Value, mark_done: bool) {
    let mut jobs = state.deploy_jobs.lock().await;
    if let Some(j) = jobs.get_mut(job_id) {
        j.events.push(event);
        if mark_done {
            j.done = true;
        }
    }
}

pub async fn appstore_deploy_start(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<AppDeploy>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let (dir, engine, owner, yaml) = prepare_deploy_stack(&state, &b)?;
    if let Some(u) = &user { state.db.audit(&u.username, "appstore-deploy", &b.name); }

    let job_id = uuid::Uuid::new_v4().to_string();
    {
        let mut jobs = state.deploy_jobs.lock().await;
        // Cap stored deploy jobs to avoid unbounded growth.
        if jobs.len() > 32 {
            let done_keys: Vec<String> = jobs.iter().filter(|(_, v)| v.done).map(|(k, _)| k.clone()).collect();
            for k in done_keys { jobs.remove(&k); }
        }
        jobs.insert(job_id.clone(), crate::state::DeployJob {
            events: vec![json!({
                "type": "phase",
                "phase": "prepare",
                "message": format!("Saved stack '{}' ({engine}, owner: {owner})", b.name),
            })],
            done: false,
        });
    }

    let state_bg = state.clone();
    let job_bg = job_id.clone();
    let stack_name = b.name.clone();
    let yaml_bg = yaml.clone();
    tokio::spawn(async move {
        push_deploy_event(&state_bg, &job_bg, json!({
            "type": "phase",
            "phase": "pull",
            "message": format!("Pulling image(s) and starting stack '{stack_name}'…"),
        }), false).await;

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let state_log = state_bg.clone();
        let job_log = job_bg.clone();
        let forwarder = tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                push_deploy_event(&state_log, &job_log, json!({
                    "type": "log",
                    "line": line,
                }), false).await;
            }
        });

        let (out, deployed) = compose::compose_cmd_with_progress(
            &state_bg, &dir, &engine, &owner, &["up", "-d"], Some(tx),
        ).await;
        let _ = forwarder.await;

        if !deployed {
            let hints = collectors::appstore::diagnose_startup_logs(&[out.clone()]);
            push_deploy_event(&state_bg, &job_bg, json!({
                "type": "done",
                "ok": false,
                "deployed": false,
                "saved": true,
                "crashed": false,
                "output": out,
                "compose_yaml": yaml_bg,
                "hints": hints,
            }), true).await;
            return;
        }

        push_deploy_event(&state_bg, &job_bg, json!({
            "type": "phase",
            "phase": "verify",
            "message": "Verifying container startup health…",
        }), false).await;

        let verify = verify_deployed_stack(&state_bg, &stack_name).await;
        push_deploy_event(&state_bg, &job_bg, json!({
            "type": "done",
            "ok": !verify.crashed,
            "deployed": true,
            "saved": true,
            "crashed": verify.crashed,
            "output": out,
            "compose_yaml": yaml_bg,
            "containers": verify.containers,
            "logs": verify.logs,
            "hints": verify.hints,
        }), true).await;
    });

    Ok(ok_json(json!({
        "job_id": job_id,
        "name": b.name,
        "compose_yaml": yaml,
    })))
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// ---------------- Updates ----------------

pub async fn updates(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let containers = collectors::updates::build_updates(&state, false).await;
    let hp = collectors::updates::host_packages_cached(&state);
    Ok(ok_json(json!({
        "containers": containers,
        "host_packages": hp,
        "check_interval_hours": collectors::updates::update_interval_hours(&state),
        "last_checked_at": collectors::updates::last_check_at(&state),
        "next_check_at": collectors::updates::next_check_at(&state),
    })))
}

pub async fn updates_check(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let (containers, hp) = collectors::updates::run_full_check(&state).await;
    Ok(ok_json(json!({
        "containers": containers,
        "host_packages": hp,
        "check_interval_hours": collectors::updates::update_interval_hours(&state),
        "last_checked_at": collectors::updates::last_check_at(&state),
        "next_check_at": collectors::updates::next_check_at(&state),
    })))
}

// ---------------- Settings ----------------

fn settings_value(state: &AppState) -> Value {
    json!({
        "update_check_interval_hours": collectors::updates::update_interval_hours(state),
        "terminal_idle_timeout_minutes": crate::terminal::terminal_timeout_minutes(state),
        "file_manager_idle_timeout_hours": crate::files::file_manager_timeout_hours(state),
        "last_update_check_at": collectors::updates::last_check_at(state),
        "next_update_check_at": collectors::updates::next_check_at(state),
        "dsd_auto_update": crate::self_update::auto_update_enabled(state),
        "host_auto_update": collectors::updates::host_auto_update_enabled(state),
        "hostname": hostname(),
        "auth_mode": state.auth_mode(),
    })
}

pub async fn settings_get(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(settings_value(&state)))
}

#[derive(Deserialize)]
pub struct SettingsUpdate {
    pub update_check_interval_hours: Option<u64>,
    pub terminal_idle_timeout_minutes: Option<u64>,
    pub file_manager_idle_timeout_hours: Option<u64>,
    pub dsd_auto_update: Option<bool>,
    pub host_auto_update: Option<bool>,
    pub sudo_password: Option<String>,
    pub hostname: Option<String>,
    pub auth_mode: Option<String>,
}

pub async fn settings_put(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<SettingsUpdate>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    // Validate everything before mutating any setting.
    let new_hostname = match &b.hostname {
        Some(h) => {
            validate_hostname(h)?;
            Some(h.trim().to_string())
        }
        None => None,
    };
    if let Some(h) = b.update_check_interval_hours {
        if h > 168 {
            return Err(ApiErr::bad("update_check_interval_hours must be between 0 and 168"));
        }
    }
    if let Some(m) = b.terminal_idle_timeout_minutes {
        if !(1..=1440).contains(&m) {
            return Err(ApiErr::bad("terminal_idle_timeout_minutes must be between 1 and 1440"));
        }
    }
    if let Some(h) = b.file_manager_idle_timeout_hours {
        if !(1..=168).contains(&h) {
            return Err(ApiErr::bad("file_manager_idle_timeout_hours must be between 1 and 168"));
        }
    }
    if let Some(mode) = b.auth_mode.as_deref() {
        if !matches!(mode, "always" | "once_per_device" | "disabled") {
            return Err(ApiErr::bad("auth_mode must be 'always', 'once_per_device', or 'disabled'"));
        }
    }
    // Changing host OS auto-updates requires a verified sudo password,
    // checked BEFORE persisting anything. The password is never stored/logged.
    let host_auto_next: Option<bool> = match b.host_auto_update {
        Some(next) if next != collectors::updates::host_auto_update_enabled(&state) => {
            let pw = b.sudo_password.as_deref().unwrap_or("");
            if pw.is_empty() {
                return Err(ApiErr(
                    "sudo password is required to change host OS auto-updates".into(),
                    400,
                ));
            }
            state.verify_sudo_password(pw).await?;
            Some(next)
        }
        _ => None,
    };
    if let Some(h) = b.update_check_interval_hours {
        state.db.setting_set("update_check_interval_hours", &h.to_string());
    }
    if let Some(m) = b.terminal_idle_timeout_minutes {
        state.db.setting_set("terminal_idle_timeout_minutes", &m.to_string());
    }
    if let Some(h) = b.file_manager_idle_timeout_hours {
        state.db.setting_set("file_manager_idle_timeout_hours", &h.to_string());
    }
    if let Some(auto) = b.dsd_auto_update {
        crate::self_update::set_auto_update(&state, auto);
    }
    if let Some(mode) = b.auth_mode.as_deref() {
        state.db.setting_set("auth_mode", mode);
    }
    if let Some(next) = host_auto_next {
        collectors::updates::set_host_auto_update(&state, next);
        let actor = user.as_ref().map(|u| u.username.as_str()).unwrap_or("system");
        state.db.audit(actor, "host-auto-update", if next { "enabled" } else { "disabled" });
    }
    if let Some(name) = &new_hostname {
        let mut cmd = util::maybe_sudo("hostnamectl", &["set-hostname", name]);
        let (_o, e, ok) = util::run_capture(&mut cmd, 15).await;
        if !ok {
            // Fall back to the plain `hostname` command.
            let mut cmd = util::maybe_sudo("hostname", &[name]);
            let (_o2, e2, ok2) = util::run_capture(&mut cmd, 15).await;
            if !ok2 {
                return Err(ApiErr::internal(format!(
                    "failed to set hostname: {e} / {e2}"
                )));
            }
        }
        if let Some(u) = &user {
            state.db.audit(&u.username, "hostname-change", name);
        }
    }
    state.settings_changed.notify_waiters();
    if let Some(u) = &user {
        state.db.audit(&u.username, "settings-update", "");
    }
    let mut v = settings_value(&state);
    v.as_object_mut().map(|m| m.insert("ok".into(), json!(true)));
    Ok(ok_json(v))
}

/// Schedule a host power action outside dsd.service's cgroup.
///
/// Spawning `systemctl reboot` as a direct child of dsd.service races with
/// systemd stopping that unit's cgroup during shutdown: the child can be
/// SIGTERM'd before it finishes talking to PID 1, silently aborting the
/// reboot. `systemd-run --on-active=1s` creates a transient unit outside our
/// cgroup; if unavailable, detach with `setsid` so the command survives.
pub(crate) async fn trigger_power_action(action: &'static str) -> Result<(), String> {
    let unit = format!("dsd-power-{}-{}", action, uuid::Uuid::new_v4().simple());
    let mut cmd = util::maybe_sudo(
        "systemd-run",
        &["--unit", &unit, "--collect", "--on-active=1s", "/bin/systemctl", action],
    );
    let (_stdout, stderr, ok) = util::run_capture(&mut cmd, 10).await;
    if ok {
        return Ok(());
    }
    tracing::warn!("systemd-run unavailable for {action} ({stderr}); falling back to detached systemctl");
    let power_cmd = if util::is_root() {
        format!("/bin/systemctl {action}")
    } else {
        format!("sudo -n /bin/systemctl {action}")
    };
    let mut fb = tokio::process::Command::new("setsid");
    fb.arg("/bin/sh")
        .arg("-c")
        .arg(format!("sleep 1; exec {power_cmd}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    fb.spawn()
        .map(|_| ())
        .map_err(|e| format!("failed to schedule {action}: {e}"))
}

/// Reboot the host (admin only).
pub async fn system_reboot(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    if let Some(u) = &user {
        state.db.audit(&u.username, "system-reboot", "");
    }
    if let Err(err) = trigger_power_action("reboot").await {
        tracing::warn!("reboot failed to schedule: {err}");
        return Err(ApiErr::internal(format!("Reboot failed: {err}")));
    }
    Ok(ok_json(json!({ "ok": true, "message": "Reboot initiated" })))
}

/// Power off the host (admin only).
pub async fn system_poweroff(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    if let Some(u) = &user {
        state.db.audit(&u.username, "system-poweroff", "");
    }
    if let Err(err) = trigger_power_action("poweroff").await {
        tracing::warn!("poweroff failed to schedule: {err}");
        return Err(ApiErr::internal(format!("Power off failed: {err}")));
    }
    Ok(ok_json(json!({ "ok": true, "message": "Power off initiated" })))
}

/// Schedule a 10s delayed DSD restart outside its own cgroup (or detached
/// re-exec in standalone mode) so stopping dsd.service cannot kill the sleeper.
pub(crate) async fn trigger_restart_dsd() -> Result<(), String> {
    let mut check = tokio::process::Command::new("systemctl");
    check.args(["is-active", "dsd.service"]);
    let (_o, _e, active) = util::run_capture(&mut check, 5).await;
    if active {
        let unit = format!("dsd-delayed-restart-{}", uuid::Uuid::new_v4().simple());
        let mut cmd = util::maybe_sudo(
            "systemd-run",
            &[
                "--unit",
                &unit,
                "--collect",
                "--on-active=1s",
                "/bin/sh",
                "-c",
                "systemctl stop dsd.service; sleep 10; systemctl start dsd.service",
            ],
        );
        let (_o, _e, ok) = util::run_capture(&mut cmd, 10).await;
        if !ok {
            // Fallback if systemd-run is unavailable so DSD never stays permanently stopped.
            tracing::warn!("systemd-run unavailable; falling back to systemctl restart dsd.service");
            let mut fb = util::maybe_sudo("systemctl", &["restart", "dsd.service"]);
            let _ = fb.spawn();
        }
        return Ok(());
    }
    // Standalone/manual mode fallback: detach, stop current PID, wait 10s, re-exec.
    let exe = std::env::current_exe().map_err(|e| format!("cannot locate dsd executable: {e}"))?;
    let pid = std::process::id().to_string();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut cmd = tokio::process::Command::new("setsid");
    cmd.arg("/bin/sh")
        .arg("-c")
        .arg("pid=\"$1\"; shift; kill -TERM \"$pid\" 2>/dev/null || true; sleep 10; exec \"$@\"")
        .arg("_")
        .arg(&pid)
        .arg(exe)
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("failed to schedule standalone restart: {e}"))
}

/// Stop DSD completely, wait 10 seconds, then start it again (admin only).
pub async fn system_restart_dsd(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    if let Some(u) = &user {
        state.db.audit(&u.username, "system-restart-dsd", "");
    }
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        if let Err(err) = trigger_restart_dsd().await {
            tracing::warn!("restart-dsd failed to schedule: {err}");
        }
    });
    Ok(ok_json(json!({ "ok": true, "message": "Stopping DSD; restarting in 10s" })))
}

// ---------------- DSD Self-Update ----------------

pub async fn self_update_status(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(crate::self_update::status_value(&state)))
}

pub async fn self_update_check(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let st = crate::self_update::check_latest(&state).await;
    Ok(ok_json(serde_json::to_value(st).unwrap_or(json!({}))))
}

#[derive(Deserialize)]
pub struct SelfUpdateSkip { pub version: String }

pub async fn self_update_skip(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<SelfUpdateSkip>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let version = b.version.trim();
    if version.is_empty() {
        return Err(ApiErr::bad("version required"));
    }
    crate::self_update::skip_version(&state, version);
    if let Some(u) = &user {
        state.db.audit(&u.username, "self-update-skip", version);
    }
    Ok(ok_json(crate::self_update::status_value(&state)))
}

pub async fn self_update_apply(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let actor = user.as_ref().map(|u| u.username.as_str()).unwrap_or("system");
    let v = crate::self_update::apply_self_update_as(&state, actor).await?;
    Ok(ok_json(v))
}

// ---------------- Podman Pods ----------------

pub async fn pods_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let pods = collectors::pods::list_pods(&state).await;
    Ok(ok_json(json!({ "pods": pods })))
}

#[derive(Deserialize)]
pub struct PodCreate {
    pub runtime_id: String,
    pub name: String,
    pub ports: Option<Vec<String>>,
    pub labels: Option<HashMap<String, String>>,
}

pub async fn pod_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<PodCreate>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let output = collectors::pods::create_pod(&state, &b.runtime_id, &b.name, b.ports, b.labels).await?;
    if let Some(u) = &user {
        state.db.audit(&u.username, "pod-create", &b.name);
    }
    Ok(ok_json(json!({ "ok": true, "output": output })))
}

#[derive(Deserialize)]
pub struct PodUpdate {
    pub new_name: Option<String>,
    /// Alias accepted for clients that send the target name as `name`.
    pub name: Option<String>,
    pub ports: Option<Vec<String>>,
    pub labels: Option<HashMap<String, String>>,
    pub force: Option<bool>,
}

pub async fn pod_update(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, name)): Path<(String, String)>,
    Json(b): Json<PodUpdate>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    let final_name = collectors::pods::update_pod(
        &state, &runtime_id, &name, b.new_name.or(b.name), b.ports, b.labels, b.force.unwrap_or(false),
    )
    .await?;
    if let Some(u) = &user {
        state.db.audit(&u.username, "pod-update", &format!("{runtime_id}/{name}"));
    }
    Ok(ok_json(json!({ "ok": true, "name": final_name })))
}

pub async fn pod_action(
    State(state): State<AppState>, headers: HeaderMap,
    Path((runtime_id, name, action)): Path<(String, String, String)>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    collectors::pods::pod_action(&state, &runtime_id, &name, &action).await?;
    if let Some(u) = &user {
        state.db.audit(&u.username, &format!("pod-{action}"), &format!("{runtime_id}/{name}"));
    }
    Ok(ok_json(json!({ "ok": true })))
}

// ---------------- Persistent Terminals ----------------

pub async fn terminals_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let sessions = state.terminals.list().await;
    Ok(ok_json(json!({
        "sessions": sessions,
        "idle_timeout_minutes": crate::terminal::terminal_timeout_minutes(&state),
    })))
}

pub async fn terminal_delete(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    if !state.terminals.remove(&id).await {
        return Err(ApiErr::not_found("terminal session not found"));
    }
    if let Some(u) = &user {
        state.db.audit(&u.username, "terminal-close", &id);
    }
    Ok(ok_json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ApplyUpdate { pub runtime_id: String, pub container_id: String }

pub async fn updates_apply(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<ApplyUpdate>) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let msg = collectors::updates::apply_update(&state, &b.runtime_id, &b.container_id).await?;
    Ok(ok_json(json!({ "ok": msg.ok })))
}

// ---------------- Host OS upgrade ----------------

pub async fn host_upgrade_status(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let st = state.host_upgrade_status.read().await.clone();
    Ok(ok_json(serde_json::to_value(st).unwrap_or(json!({}))))
}

#[derive(Deserialize)]
pub struct HostUpgradeApply {
    pub sudo_password: String,
}

pub async fn host_upgrade_apply(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<HostUpgradeApply>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    // Verify sudo before manager detection / conflict checks so auth
    // failures surface as 400/401 regardless of the host's package manager.
    // The password is never logged or stored.
    state.verify_sudo_password(&b.sudo_password).await?;
    let manager = collectors::updates::detect_package_manager()
        .ok_or_else(|| ApiErr::bad("no supported package manager detected"))?;
    let actor = user.as_ref().map(|u| u.username.clone()).unwrap_or_else(|| "system".into());
    let status = collectors::updates::launch_host_upgrade(&state, &actor, manager.clone(), Some(b.sudo_password)).await?;
    Ok(ok_json(json!({
        "ok": true,
        "started": true,
        "manager": manager,
        "status": status,
    })))
}

// ---------------- Hardware specs ----------------

pub async fn system_hardware(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let specs = collectors::system::collect_hardware_specs().await;
    Ok(ok_json(serde_json::to_value(specs).unwrap_or(json!({}))))
}

// ---------------- Tailscale ----------------

pub async fn tailscale_status(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let st = collectors::tailscale::status().await;
    Ok(ok_json(serde_json::to_value(st).unwrap_or(json!({}))))
}

pub async fn tailscale_install(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let job_id = collectors::tailscale::start_install(&state).await;
    if let Some(u) = &user { state.db.audit(&u.username, "tailscale-install", ""); }
    Ok(ok_json(json!({ "job_id": job_id })))
}

#[derive(Deserialize)]
pub struct TsLogin {
    pub auth_key: Option<String>,
    pub authkey: Option<String>,
    pub hostname: Option<String>,
    pub accept_routes: Option<bool>,
}

pub async fn tailscale_login(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<TsLogin>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let key = b.auth_key.clone().or(b.authkey.clone());
    let out = collectors::tailscale::login(key.as_deref(), b.hostname.as_deref(), b.accept_routes.unwrap_or(false)).await;
    if let Some(u) = &user { state.db.audit(&u.username, "tailscale-login", ""); }
    Ok(ok_json(json!({
        "auth_url": out.auth_url,
        "backend_state": out.backend_state,
        "message": out.message,
    })))
}

#[derive(Deserialize)]
pub struct TsServe { pub enable: bool, pub port: Option<u16> }

pub async fn tailscale_serve(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<TsServe>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let port = b.port.unwrap_or(8440);
    let url = collectors::tailscale::serve(b.enable, port).await.map_err(|e| ApiErr::internal(e.to_string()))?;
    if let Some(u) = &user { state.db.audit(&u.username, "tailscale-serve", &port.to_string()); }
    Ok(ok_json(json!({ "ok": true, "serve_url": url })))
}

// ---------------- Users ----------------

pub async fn host_users_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "users": hostusers::host_users(), "privileged": util::is_root(), "current_uid": util::current_uid() })))
}

#[derive(Deserialize)]
pub struct HostUserCreate {
    pub username: String,
    pub shell: Option<String>,
    pub groups: Option<Vec<String>>,
    pub enable_linger: Option<bool>,
    pub sudo_password: Option<String>,
}

pub async fn host_user_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<HostUserCreate>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    if b.username.trim().is_empty() { return Err(ApiErr::bad("username required")); }
    if !hostusers::valid_username(b.username.trim()) { return Err(ApiErr::bad("invalid username")); }
    if util::uid_for_user(b.username.trim()).is_some() { return Err(ApiErr(format!("user '{}' already exists", b.username.trim()), 409)); }
    let shell = b.shell.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/bash".into());
    if !shell.starts_with('/') || shell.contains(char::is_whitespace) || shell.contains("..") {
        return Err(ApiErr::bad("shell must be an absolute path"));
    }
    if !std::path::Path::new(&shell).exists() {
        return Err(ApiErr(format!("shell_not_installed: {shell} is not installed on this host"), 409));
    }
    let pw = b.sudo_password.as_deref().filter(|p| !p.is_empty());
    if let Some(pw) = pw { state.verify_sudo_password(pw).await?; }
    let mut args: Vec<String> = vec!["-m".into(), "-s".into(), shell];
    if let Some(groups) = &b.groups {
        if !groups.is_empty() { args.push("-G".into()); args.push(groups.join(",")); }
    }
    args.push(b.username.trim().to_string());
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (_o, e, ok) = util::run_privileged("useradd", &arg_refs, pw, 30).await;
    if !ok && util::uid_for_user(&b.username).is_none() {
        return Err(ApiErr::internal(format!("useradd failed: {}", e.trim())));
    }
    if b.enable_linger.unwrap_or(false) {
        let _ = util::run_privileged("loginctl", &["enable-linger", &b.username], pw, 10).await;
    }
    if let Some(u) = &user { state.db.audit(&u.username, "host-user-create", &b.username); }
    let created = hostusers::host_users().into_iter().find(|u| u.username == b.username);
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "user": created }))).into_response())
}

pub async fn host_shells(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({
        "shells": hostusers::shell_options(),
        "package_manager": collectors::updates::detect_package_manager(),
        "privileged": util::is_root(),
    })))
}

#[derive(Deserialize)]
pub struct ShellInstall { pub shell: String, pub sudo_password: Option<String> }

pub async fn host_shell_install(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<ShellInstall>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let name = b.shell.trim().rsplit('/').next().unwrap_or("").to_string();
    let def = hostusers::KNOWN_SHELLS.iter().find(|d| d.name == name && !d.package.is_empty())
        .ok_or_else(|| ApiErr::bad("this shell cannot be installed from DSD"))?;
    if let Some(path) = hostusers::find_shell(def.name) {
        return Ok(ok_json(json!({ "ok": true, "path": path, "already_installed": true })));
    }
    let pw = b.sudo_password.as_deref().filter(|p| !p.is_empty());
    if !util::is_root() {
        state.verify_sudo_password(pw.unwrap_or("")).await?;
    }
    let manager = collectors::updates::detect_package_manager()
        .ok_or_else(|| ApiErr::bad("no supported package manager detected"))?;
    let (prog, args) = hostusers::install_command(&manager, def.package)
        .ok_or_else(|| ApiErr::bad("unsupported package manager"))?;
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (o, e, ok) = util::run_privileged(&prog, &arg_refs, pw, 600).await;
    let found = hostusers::find_shell(def.name);
    if let Some(u) = &user { state.db.audit(&u.username, "host-shell-install", def.name); }
    match (ok, found) {
        (true, Some(path)) => Ok(ok_json(json!({ "ok": true, "path": path, "manager": manager }))),
        _ => {
            let tail: String = format!("{o}\n{e}").lines().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
            Err(ApiErr::internal(format!("installing {} failed: {}", def.package, tail.trim())))
        }
    }
}

#[derive(Deserialize)]
pub struct HostUserDelete { pub sudo_password: Option<String>, pub remove_home: Option<bool> }

pub async fn host_user_delete(
    State(state): State<AppState>, headers: HeaderMap,
    Path(username): Path<String>, Json(b): Json<HostUserDelete>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let entry = util::parse_passwd().into_iter().find(|e| e.username == username)
        .ok_or_else(|| ApiErr(format!("user '{username}' not found"), 404))?;
    if let Some(reason) = hostusers::delete_block_reason(&entry.username, entry.uid, util::current_uid()) {
        return Err(ApiErr(format!("Cannot delete '{username}': {reason}"), 403));
    }
    let target = hostusers::host_users().into_iter().find(|u| u.username == username);
    let target_is_sudoer = target.as_ref().map(|u| u.is_sudoer).unwrap_or(false);
    let pw = b.sudo_password.as_deref().filter(|p| !p.is_empty());
    // A sudo password is mandatory for sudoer accounts, and whenever DSD itself is unprivileged.
    if pw.is_none() && (target_is_sudoer || !util::is_root()) {
        return Err(ApiErr::bad("sudo password is required to delete this account"));
    }
    if let Some(p) = pw { state.verify_sudo_password(p).await?; }

    // Best-effort: disable linger and end any live sessions first.
    let _ = util::run_privileged("loginctl", &["disable-linger", &username], pw, 10).await;
    let _ = util::run_privileged("loginctl", &["terminate-user", &username], pw, 10).await;
    let remove_home = b.remove_home.unwrap_or(false);
    let mut args = vec!["-f"];
    if remove_home { args.push("-r"); }
    args.push(&username);
    let (_o, e, ok) = util::run_privileged("userdel", &args, pw, 60).await;
    if !ok && util::uid_for_user(&username).is_some() {
        return Err(ApiErr::internal(format!("userdel failed: {}", e.trim())));
    }
    if let Some(u) = &user { state.db.audit(&u.username, "host-user-delete", &username); }
    Ok(ok_json(json!({ "ok": true, "removed_home": remove_home })))
}

#[derive(Deserialize)]
pub struct LingerBody { pub enabled: bool }

pub async fn host_user_linger(
    State(state): State<AppState>, headers: HeaderMap,
    Path(username): Path<String>, Json(b): Json<LingerBody>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    let action = if b.enabled { "enable-linger" } else { "disable-linger" };
    let mut c = util::maybe_sudo("loginctl", &[action, &username]);
    let (_o, e, ok) = util::run_capture(&mut c, 10).await;
    if !ok {
        // Fall back to the linger file (works when we have write access to /var/lib/systemd/linger)
        let path = format!("/var/lib/systemd/linger/{username}");
        let fb = if b.enabled { std::fs::write(&path, "") } else { std::fs::remove_file(&path) };
        if fb.is_err() { return Err(ApiErr::internal(format!("loginctl failed: {e}"))); }
    }
    if let Some(u) = &user { state.db.audit(&u.username, "host-linger", &username); }
    Ok(ok_json(json!({ "ok": true })))
}

pub async fn host_user_services(
    State(state): State<AppState>, headers: HeaderMap,
    Path(username): Path<String>,
) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let all = cont::list_containers(&state).await;
    let mine: Vec<ContainerInfo> = all.into_iter().filter(|c| c.owner == username).collect();
    let uid = util::uid_for_user(&username).unwrap_or(0);
    let units = hostusers::user_systemd_units(&username, uid).await;
    Ok(ok_json(json!({ "podman_containers": mine, "systemd_user_units": units })))
}

pub async fn dsd_users(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "admin")?;
    Ok(ok_json(json!({
        "users": state.db.list_users(),
        "audit_log": state.db.audit_log(100),
    })))
}

#[derive(Deserialize)]
pub struct DsdUserCreate { pub username: String, pub password: String, pub role: String }

pub async fn dsd_user_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<DsdUserCreate>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    if !["admin", "operator", "viewer"].contains(&b.role.as_str()) {
        return Err(ApiErr::bad("role must be admin, operator or viewer"));
    }
    if b.password.len() < 6 { return Err(ApiErr::bad("password must be at least 6 characters")); }
    let hash = auth::hash_password(&b.password)?;
    let created = state.db.create_user(b.username.trim(), &hash, &b.role)
        .map_err(|e| ApiErr::bad(&e.to_string()))?;
    if let Some(u) = &user { state.db.audit(&u.username, "dsd-user-create", &b.username); }
    Ok((StatusCode::CREATED, Json(json!({ "user": created }))).into_response())
}

pub async fn dsd_user_delete(
    State(state): State<AppState>, headers: HeaderMap,
    Path(id): Path<i64>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    if let Some(u) = &user {
        if u.id == id { return Err(ApiErr::bad("cannot delete your own account")); }
    }
    let target = state.db.get_user_by_id(id).map(|u| u.username).unwrap_or_default();
    if !state.db.delete_user(id) { return Err(ApiErr::not_found("user not found")); }
    if let Some(u) = &user { state.db.audit(&u.username, "dsd-user-delete", &target); }
    Ok(ok_json(json!({ "ok": true })))
}

// ---------------- Bookmarks ----------------

#[derive(Deserialize)]
pub struct BookmarkInput {
    #[allow(dead_code)]
    pub id: Option<i64>,
    pub name: String,
    pub url: String,
    pub category: Option<String>,
    pub icon: Option<String>,
    pub check_enabled: Option<bool>,
}

fn bookmark_from(id: i64, b: &BookmarkInput) -> Bookmark {
    Bookmark {
        id, name: b.name.clone(), url: b.url.clone(),
        category: b.category.clone().unwrap_or_else(|| "General".into()),
        icon: b.icon.clone().unwrap_or_default(),
        check_enabled: b.check_enabled.unwrap_or(true),
        status: "unknown".into(), latency_ms: None, uptime_24h: None,
    }
}

pub async fn bookmarks_list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    Ok(ok_json(json!({ "bookmarks": state.db.list_bookmarks() })))
}

pub async fn bookmark_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<BookmarkInput>) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let created = state.db.create_bookmark(&bookmark_from(0, &b)).map_err(|e| ApiErr::internal(e.to_string()))?;
    Ok((StatusCode::CREATED, Json(json!({ "bookmark": created }))).into_response())
}

pub async fn bookmark_update(
    State(state): State<AppState>, headers: HeaderMap,
    Path(id): Path<i64>, Json(b): Json<BookmarkInput>,
) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    if !state.db.update_bookmark(&bookmark_from(id, &b)) { return Err(ApiErr::not_found("bookmark not found")); }
    let updated = state.db.list_bookmarks().into_iter().find(|x| x.id == id);
    Ok(ok_json(json!({ "bookmark": updated })))
}

pub async fn bookmark_delete(
    State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>,
) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    if !state.db.delete_bookmark(id) { return Err(ApiErr::not_found("bookmark not found")); }
    Ok(ok_json(json!({ "ok": true })))
}

/// Background bookmark health prober (HTTP, TCP fallback).
pub async fn run_bookmark_prober(state: AppState) {
    let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
    ticker.tick().await;
    loop {
        ticker.tick().await;
        for b in state.db.list_bookmarks().into_iter().filter(|b| b.check_enabled) {
            let start = std::time::Instant::now();
            let up = probe(&state, &b.url).await;
            let latency = start.elapsed().as_millis() as u32;
            state.db.set_bookmark_status(b.id, if up { "up" } else { "down" }, Some(latency));
        }
    }
}

async fn probe(state: &AppState, url: &str) -> bool {
    if let Ok(resp) = state.http.get(url).send().await {
        return resp.status().as_u16() < 400;
    }
    // TCP fallback
    if let Ok(u) = url::Url::parse(url) {
        let host = u.host_str().unwrap_or("");
        let port = u.port().unwrap_or(if u.scheme() == "https" { 443 } else { 80 });
        if !host.is_empty() {
            let addr = format!("{host}:{port}");
            if let Ok(addrs) = tokio::net::lookup_host(addr).await {
                let addrs: Vec<std::net::SocketAddr> = addrs.collect();
                for a in addrs {
                    if tokio::time::timeout(std::time::Duration::from_secs(3), tokio::net::TcpStream::connect(a)).await.map(|r| r.is_ok()).unwrap_or(false) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

// ---------------- Systemd ----------------

#[derive(Deserialize)]
pub struct SystemdQuery { pub scope: Option<String>, #[allow(dead_code)] pub user: Option<String> }

pub async fn systemd_units(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<SystemdQuery>) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let scope = q.scope.clone().unwrap_or_else(|| "system".into());
    let units = hostusers::systemd_units(&scope, q.user.as_deref()).await;
    Ok(ok_json(json!({ "units": units })))
}

#[derive(Deserialize, Default)]
pub struct SystemdActionBody {
    pub scope: Option<String>,
    pub user: Option<String>,
}

pub async fn systemd_action(
    State(state): State<AppState>, headers: HeaderMap,
    Path((name, action)): Path<(String, String)>,
    Query(q): Query<SystemdQuery>,
    body: Option<Json<SystemdActionBody>>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    if !["start", "stop", "restart", "reload"].contains(&action.as_str()) {
        return Err(ApiErr::bad("unsupported systemd action"));
    }
    // The web UI passes scope/user as query params; a JSON body, when sent, wins.
    let b = body.map(|j| j.0).unwrap_or_default();
    let scope = b.scope.clone().or(q.scope.clone()).unwrap_or_else(|| "system".into());
    let target_user = b.user.clone().or(q.user.clone());
    let mut cmd = if scope == "user" {
        let mut c = util::maybe_sudo("systemctl", &["--user", &action, &name]);
        if let Some(u) = &target_user { c.env("XDG_RUNTIME_DIR", format!("/run/user/{}", util::uid_for_user(u).unwrap_or(1000))); }
        c
    } else {
        util::maybe_sudo("systemctl", &[&action, &name])
    };
    let (_o, e, ok) = util::run_capture(&mut cmd, 30).await;
    if !ok { return Err(ApiErr::internal(format!("systemctl {action} {name} failed: {e}"))); }
    if let Some(u) = &user { state.db.audit(&u.username, &format!("systemd-{action}"), &name); }
    Ok(ok_json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct LinesQuery { pub lines: Option<usize>, pub scope: Option<String>, #[allow(dead_code)] pub user: Option<String> }

pub async fn systemd_logs(
    State(state): State<AppState>, headers: HeaderMap,
    Path(name): Path<String>, Query(q): Query<LinesQuery>,
) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let n = q.lines.unwrap_or(150).to_string();
    let mut args: Vec<String> = vec!["-u".into(), name.clone()];
    if q.scope.as_deref() == Some("user") { args.push("--user".into()); }
    args.push("-n".into()); args.push(n);
    args.push("--no-pager".into());
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (out, err, _ok) = util::run_program("journalctl", &arg_refs, 15).await;
    let text = if out.is_empty() { err } else { out };
    let lines: Vec<String> = text.lines().map(|s| s.to_string()).collect();
    Ok(ok_json(json!({ "lines": lines })))
}

// ---------------- Proxmox ----------------

fn proxmox_config(state: &AppState) -> Option<(String, String, String, bool)> {
    let url = state.db.setting_get("proxmox_url")?;
    let tid = state.db.setting_get("proxmox_token_id").unwrap_or_default();
    let secret = state.db.setting_get("proxmox_token_secret").unwrap_or_default();
    let insecure = state.db.setting_get("proxmox_insecure").map(|v| v == "1").unwrap_or(false);
    Some((url.trim_end_matches('/').to_string(), tid, secret, insecure))
}

fn proxmox_client(state: &AppState, insecure: bool) -> reqwest::Client {
    if !insecure {
        return state.http.clone();
    }
    let b = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .danger_accept_invalid_certs(true);
    b.build().unwrap_or_else(|_| state.http.clone())
}

pub async fn proxmox_status(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    state.require(&headers, "viewer")?;
    let Some((url, tid, secret, insecure)) = proxmox_config(&state) else {
        return Ok(ok_json(json!({ "configured": false, "connected": false, "nodes": [], "guests": [] })));
    };
    let client = proxmox_client(&state, insecure);
    let auth = format!("PVEAPIToken={tid}={secret}");
    let nodes_resp = client.get(format!("{url}/api2/json/nodes")).header("Authorization", &auth).send().await;
    let nodes_val = match nodes_resp {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.unwrap_or(json!({})),
        _ => return Ok(ok_json(json!({ "configured": true, "connected": false, "nodes": [], "guests": [] }))),
    };
    let nodes = nodes_val.get("data").cloned().unwrap_or(json!([]));
    let mut guests = Vec::new();
    if let Some(arr) = nodes.as_array() {
        for n in arr {
            let node = n.get("node").and_then(|x| x.as_str()).unwrap_or("").to_string();
            if node.is_empty() { continue; }
            for kind in ["qemu", "lxc"] {
                if let Ok(r) = client.get(format!("{url}/api2/json/nodes/{node}/{kind}")).header("Authorization", &auth).send().await {
                    if r.status().is_success() {
                        if let Ok(v) = r.json::<Value>().await {
                            if let Some(garr) = v.get("data").and_then(|x| x.as_array()) {
                                for g in garr {
                                    guests.push(json!({
                                        "vmid": g.get("vmid").and_then(|x| x.as_u64()).unwrap_or(0),
                                        "name": g.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                                        "node": node,
                                        "kind": kind,
                                        "status": g.get("status").and_then(|x| x.as_str()).unwrap_or(""),
                                        "cpu": g.get("cpu").and_then(|x| x.as_f64()).unwrap_or(0.0),
                                        "mem": g.get("mem").and_then(|x| x.as_u64()).unwrap_or(0),
                                        "maxmem": g.get("maxmem").and_then(|x| x.as_u64()).unwrap_or(0),
                                    }));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(ok_json(json!({ "configured": true, "connected": true, "nodes": nodes, "guests": guests })))
}

#[derive(Deserialize)]
pub struct ProxmoxConfigBody {
    pub url: String,
    pub token_id: String,
    pub token_secret: String,
    pub insecure_tls: Option<bool>,
}

pub async fn proxmox_config_post(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<ProxmoxConfigBody>) -> ApiResult<Response> {
    let user = state.require(&headers, "admin")?;
    state.db.setting_set("proxmox_url", &b.url);
    state.db.setting_set("proxmox_token_id", &b.token_id);
    state.db.setting_set("proxmox_token_secret", &b.token_secret);
    state.db.setting_set("proxmox_insecure", if b.insecure_tls.unwrap_or(false) { "1" } else { "0" });
    if let Some(u) = &user { state.db.audit(&u.username, "proxmox-config", ""); }
    Ok(ok_json(json!({ "ok": true })))
}

pub async fn proxmox_guest_action(
    State(state): State<AppState>, headers: HeaderMap,
    Path((node, kind, vmid, action)): Path<(String, String, u32, String)>,
) -> ApiResult<Response> {
    let user = state.require(&headers, "operator")?;
    if !["start", "shutdown", "stop", "reboot"].contains(&action.as_str()) {
        return Err(ApiErr::bad("unsupported proxmox action"));
    }
    if !["qemu", "lxc"].contains(&kind.as_str()) { return Err(ApiErr::bad("kind must be qemu or lxc")); }
    let Some((url, tid, secret, insecure)) = proxmox_config(&state) else {
        return Err(ApiErr::bad("proxmox is not configured"));
    };
    let client = proxmox_client(&state, insecure);
    let auth = format!("PVEAPIToken={tid}={secret}");
    let resp = client.post(format!("{url}/api2/json/nodes/{node}/{kind}/{vmid}/status/{action}"))
        .header("Authorization", &auth).send().await
        .map_err(|e| ApiErr::internal(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(ApiErr::internal(format!("proxmox HTTP {}", resp.status())));
    }
    if let Some(u) = &user { state.db.audit(&u.username, &format!("proxmox-{action}"), &format!("{node}/{kind}/{vmid}")); }
    Ok(ok_json(json!({ "ok": true })))
}

// ---------------- Alerts ----------------

pub async fn alerts_get(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    #[derive(serde::Serialize)]
    struct AlertsResp {
        rules: Vec<AlertRule>,
        events: Vec<AlertEvent>,
        webhooks: Vec<WebhookConfig>,
    }
    state.require(&headers, "viewer")?;
    Ok(Json(AlertsResp {
        rules: state.db.list_rules(),
        events: state.db.list_events(100),
        webhooks: state.db.list_webhooks(),
    }).into_response())
}

#[derive(Deserialize)]
pub struct RuleInput {
    pub name: String,
    pub metric: Option<String>,
    pub field: Option<String>,
    pub operator: Option<String>,
    pub comparison: Option<String>,
    pub op: Option<String>,
    pub threshold: Option<f64>,
    pub value: Option<f64>,
    pub duration_secs: Option<i64>,
    pub severity: Option<String>,
    pub enabled: Option<bool>,
    pub webhook_id: Option<i64>,
}

pub async fn alert_rule_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<RuleInput>) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let severity = b.severity.clone().map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| ["info", "warning", "critical"].contains(&s.as_str()))
        .unwrap_or_else(|| "warning".into());
    let rule = AlertRule {
        id: 0,
        name: b.name.clone(),
        metric: b.metric.clone().or(b.field.clone()).unwrap_or_else(|| "cpu_pct".into()),
        operator: b.operator.clone().or(b.comparison.clone()).or(b.op.clone()).unwrap_or_else(|| ">=".into()),
        threshold: b.threshold.or(b.value).unwrap_or(90.0),
        duration_secs: b.duration_secs.unwrap_or(60).max(0),
        severity,
        enabled: b.enabled.unwrap_or(true),
        webhook_id: b.webhook_id,
        created_at: now_rfc3339(),
    };
    let created = state.db.create_rule(&rule).map_err(|e| ApiErr::internal(e.to_string()))?;
    Ok((StatusCode::CREATED, Json(json!({ "rule": created }))).into_response())
}

pub async fn alert_rule_delete(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    if !state.db.delete_rule(id) { return Err(ApiErr::not_found("rule not found")); }
    Ok(ok_json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct WebhookInput {
    pub name: String,
    pub url: String,
    pub kind: Option<String>,
    pub enabled: Option<bool>,
}

pub async fn webhook_create(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<WebhookInput>) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    let kind = b.kind.clone().map(|k| k.trim().to_ascii_lowercase()).unwrap_or_default();
    let kind = if ["discord", "telegram", "ntfy", "gotify", "generic"].contains(&kind.as_str()) { kind } else { "generic".to_string() };
    let created = state.db.create_webhook(&b.name, &b.url, &kind, b.enabled.unwrap_or(true));
    Ok((StatusCode::CREATED, Json(json!({ "webhook": created }))).into_response())
}

pub async fn webhook_delete(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>) -> ApiResult<Response> {
    state.require(&headers, "operator")?;
    if !state.db.delete_webhook(id) { return Err(ApiErr::not_found("webhook not found")); }
    Ok(ok_json(json!({ "ok": true })))
}

// Keep HashMap import referenced for potential query helpers.
#[allow(dead_code)]
fn _unused(_m: HashMap<String, String>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostname_validation_accepts_rfc1123_names() {
        assert!(validate_hostname("server").is_ok());
        assert!(validate_hostname("my-server").is_ok());
        assert!(validate_hostname("server1").is_ok());
        assert!(validate_hostname("nas.home.lan").is_ok());
        assert!(validate_hostname("A-B.c3").is_ok());
        assert!(validate_hostname(&"a".repeat(63)).is_ok());
    }

    #[test]
    fn hostname_validation_rejects_bad_names() {
        assert!(validate_hostname("").is_err());
        assert!(validate_hostname(&"a".repeat(64)).is_err());
        assert!(validate_hostname("-server").is_err());
        assert!(validate_hostname("server-").is_err());
        assert!(validate_hostname(".server").is_err());
        assert!(validate_hostname("server.").is_err());
        assert!(validate_hostname("my..server").is_err());
        assert!(validate_hostname("my_server").is_err());
        assert!(validate_hostname("my server").is_err());
        assert!(validate_hostname("server!").is_err());
        assert!(validate_hostname("a.-b").is_err());
        assert!(validate_hostname("a.b-").is_err());
        assert!(validate_hostname("-").is_err());
    }

    static PATH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Mock systemd-run/systemctl/setsid/sudo on PATH so reboot logic is
    /// verifiable without ever rebooting the test host.
    fn install_power_mocks(dir: &std::path::Path, systemd_run_exit: &str) -> (String, String) {
        let log = dir.join("calls.log");
        let scripts = [
            ("systemd-run", format!("#!/bin/sh\necho \"systemd-run $*\" >> \"$DSD_TEST_LOG\"\nexit {systemd_run_exit}\n")),
            ("systemctl", "#!/bin/sh\necho \"systemctl $*\" >> \"$DSD_TEST_LOG\"\nexit ${DSD_SYSTEMCTL_EXIT:-0}\n".into()),
            ("setsid", "#!/bin/sh\necho \"setsid $*\" >> \"$DSD_TEST_LOG\"\n".into()),
            ("sudo", "#!/bin/sh\n[ \"$1\" = \"-n\" ] && shift\necho \"sudo $*\" >> \"$DSD_TEST_LOG\"\nexec \"$@\"\n".into()),
        ];
        for (name, body) in scripts {
            let p = dir.join(name);
            std::fs::write(&p, body).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let orig = std::env::var("PATH").unwrap_or_default();
        (format!("{}:{}", dir.display(), orig), log.to_string_lossy().into_owned())
    }

    #[tokio::test]
    async fn reboot_uses_systemd_run_outside_dsd_cgroup() {
        let _guard = PATH_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dsd-power-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let (path, log) = install_power_mocks(&dir, "0");
        std::env::set_var("PATH", &path);
        std::env::set_var("DSD_TEST_LOG", &log);
        let res = trigger_power_action("reboot").await;
        std::env::set_var("PATH", &orig_path);
        std::env::remove_var("DSD_TEST_LOG");
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(res.is_ok(), "reboot scheduling failed: {res:?}");
        assert!(calls.contains("--on-active=1s /bin/systemctl reboot"), "unexpected calls: {calls}");
        assert!(calls.contains("--unit dsd-power-reboot-"), "unexpected calls: {calls}");
        assert!(!calls.contains("setsid"), "fallback should not run: {calls}");
    }

    #[tokio::test]
    async fn reboot_falls_back_to_detached_systemctl() {
        let _guard = PATH_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dsd-power-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let (path, log) = install_power_mocks(&dir, "1");
        std::env::set_var("PATH", &path);
        std::env::set_var("DSD_TEST_LOG", &log);
        let res = trigger_power_action("poweroff").await;
        // Detached fallback is spawned asynchronously; give the mock time to log.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        std::env::set_var("PATH", &orig_path);
        std::env::remove_var("DSD_TEST_LOG");
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(res.is_ok(), "fallback failed: {res:?}");
        assert!(calls.contains("setsid /bin/sh -c sleep 1; exec"), "unexpected calls: {calls}");
        assert!(calls.contains("/bin/systemctl poweroff"), "unexpected calls: {calls}");
    }

    #[tokio::test]
    async fn poweroff_uses_systemd_run_outside_dsd_cgroup() {
        let _guard = PATH_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dsd-power-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let (path, log) = install_power_mocks(&dir, "0");
        std::env::set_var("PATH", &path);
        std::env::set_var("DSD_TEST_LOG", &log);
        let res = trigger_power_action("poweroff").await;
        std::env::set_var("PATH", &orig_path);
        std::env::remove_var("DSD_TEST_LOG");
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(res.is_ok(), "poweroff scheduling failed: {res:?}");
        assert!(calls.contains("--on-active=1s /bin/systemctl poweroff"), "unexpected calls: {calls}");
        assert!(calls.contains("--unit dsd-power-poweroff-"), "unexpected calls: {calls}");
        assert!(!calls.contains("setsid"), "fallback should not run: {calls}");
    }

    #[tokio::test]
    async fn restart_dsd_delays_outside_cgroup() {
        let _guard = PATH_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dsd-power-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let (path, log) = install_power_mocks(&dir, "0");
        std::env::set_var("PATH", &path);
        std::env::set_var("DSD_TEST_LOG", &log);
        let res = trigger_restart_dsd().await;
        std::env::set_var("PATH", &orig_path);
        std::env::remove_var("DSD_TEST_LOG");
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(res.is_ok(), "restart-dsd scheduling failed: {res:?}");
        assert!(calls.contains("systemctl is-active dsd.service"), "unexpected calls: {calls}");
        assert!(calls.contains("--unit dsd-delayed-restart-"), "unexpected calls: {calls}");
        assert!(calls.contains("systemctl stop dsd.service; sleep 10; systemctl start dsd.service"), "unexpected calls: {calls}");
    }

    #[tokio::test]
    async fn restart_dsd_standalone_detaches() {
        let _guard = PATH_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dsd-power-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let orig_path = std::env::var("PATH").unwrap_or_default();
        let (path, log) = install_power_mocks(&dir, "0");
        std::env::set_var("PATH", &path);
        std::env::set_var("DSD_TEST_LOG", &log);
        std::env::set_var("DSD_SYSTEMCTL_EXIT", "1");
        let res = trigger_restart_dsd().await;
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        std::env::set_var("PATH", &orig_path);
        std::env::remove_var("DSD_TEST_LOG");
        std::env::remove_var("DSD_SYSTEMCTL_EXIT");
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(res.is_ok(), "standalone restart failed: {res:?}");
        assert!(calls.contains("setsid /bin/sh -c"), "unexpected calls: {calls}");
        assert!(calls.contains("sleep 10; exec"), "unexpected calls: {calls}");
    }
}
