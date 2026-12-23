use crate::auth::{ApiErr, ApiResult};
use crate::models::*;
use crate::state::AppState;
use crate::util;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StackMeta {
    pub engine: String,
    pub owner: String,
}

fn meta_path(dir: &Path) -> PathBuf { dir.join(".dsd-meta.json") }
const COMPOSE_FILES: [&str; 4] = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

fn compose_file(dir: &Path) -> Option<PathBuf> {
    for name in COMPOSE_FILES {
        let p = dir.join(name);
        if p.exists() { return Some(p); }
    }
    None
}

pub fn validate_stack_name(name: &str) -> ApiResult<()> {
    if name.is_empty() || name == "." || name.len() > 64 || name.contains("..") || name.contains('/') || name.contains('\\') {
        return Err(ApiErr::bad("invalid stack name"));
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
        return Err(ApiErr::bad("stack name may only contain letters, digits, '-' '_' '.'"));
    }
    Ok(())
}

#[derive(Deserialize, Default, Clone, Copy)]
pub enum RemoveFiles {
    #[default]
    #[serde(rename = "false")]
    Keep,
    #[serde(rename = "compose")]
    Compose,
    #[serde(rename = "true")]
    All,
}

impl RemoveFiles {
    pub fn as_str(&self) -> &'static str {
        match self {
            RemoveFiles::Keep => "false",
            RemoveFiles::Compose => "compose",
            RemoveFiles::All => "true",
        }
    }
}

/// Bound user-visible command output: keep the front of the message, cap length.
fn short_output(output: &str) -> String {
    const MAX: usize = 500;
    let trimmed = output.trim();
    if trimmed.chars().count() <= MAX {
        trimmed.to_string()
    } else {
        format!("{}…", trimmed.chars().take(MAX).collect::<String>())
    }
}

/// Compose project names are normalized (lowercase, only [a-z0-9_-] kept) when
/// labeling containers created by real Compose; direct fallback deployments
/// label with the raw stack name. Down must therefore try both spellings.
fn normalize_project_name(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect()
}

fn check_stack_dir(dir: &Path) -> ApiResult<()> {
    match dir.symlink_metadata() {
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(ApiErr::bad("expected a stack directory, not a file or symlink")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(ApiErr::not_found("stack not found")),
        Err(e) => Err(ApiErr::internal(e.to_string())),
    }
}

/// Deletes a stack. Returns `Some(warning)` only for the `All` escape hatch:
/// `remove_files=true` still removes the (stale) stack directory when
/// `compose down` fails — e.g. the engine is gone — so such stacks stay
/// deletable; the caller reports the warning and containers may be orphaned.
pub async fn delete_stack(state: &AppState, name: &str, files: RemoveFiles) -> ApiResult<Option<String>> {
    validate_stack_name(name)?;
    let dir = stack_dir(state, name);
    check_stack_dir(&dir)?;
    let file = compose_file(&dir).ok_or_else(|| ApiErr::not_found("stack configuration not found"))?;
    if !file.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(ApiErr::bad("expected a regular Compose file"));
    }
    let meta = read_meta(&dir);
    let (output, ok) = compose_cmd_status(state, &dir, &meta.engine, &meta.owner, &["down"]).await;
    let mut warning = None;
    if !ok {
        let detail = short_output(&output);
        if matches!(files, RemoveFiles::All) {
            warning = Some(format!("Compose down failed: {detail}"));
        } else {
            return Err(ApiErr::internal(format!("Compose down failed: {detail}")));
        }
    }

    check_stack_dir(&dir)?;
    match files {
        RemoveFiles::Keep => Ok(warning),
        RemoveFiles::All => std::fs::remove_dir_all(&dir)
            .map(|()| warning)
            .map_err(|e| ApiErr::internal(format!("Could not remove stack directory: {e}"))),
        RemoveFiles::Compose => {
            // Keep the active file until last so a failed cleanup can be retried.
            let alternatives = COMPOSE_FILES.iter().map(|name| dir.join(name)).filter(|p| p != &file);
            for path in alternatives.chain([meta_path(&dir), file.clone()]) {
                match std::fs::remove_file(&path) {
                    Ok(()) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(e) => return Err(ApiErr::internal(format!("Could not remove {}: {e}", path.display()))),
                }
            }
            // Remove the stack folder only if it is now completely empty (never touches user data/volumes).
            let _ = std::fs::remove_dir(&dir);
            Ok(warning)
        }
    }
}

/// Fully qualify short image names (e.g. `caddy` -> `docker.io/library/caddy`)
/// so Podman doesn't need to prompt for a registry (fails without a TTY).
/// Docker Hardened Images (`dhi/*` or `docker.io/dhi/*`) live on `dhi.io`.
pub fn qualify_image(image: &str) -> String {
    let image = image.trim();
    if let Some(rest) = image.strip_prefix("docker.io/dhi/") {
        return format!("dhi.io/{rest}");
    }
    let first = image.split('/').next().unwrap_or("");
    let has_registry = image.contains('/') && (first.contains('.') || first.contains(':') || first == "localhost");
    if has_registry { return image.to_string(); }
    if let Some(rest) = image.strip_prefix("dhi/") {
        return format!("dhi.io/{rest}");
    }
    if image.contains('/') { format!("docker.io/{image}") } else { format!("docker.io/library/{image}") }
}

fn is_auth_pull_error(output: &str) -> bool {
    let lower = output.to_lowercase();
    lower.contains("requested access to the resource is denied")
        || lower.contains("pull access denied")
        || lower.contains("authentication required")
        || lower.contains("unauthorized")
}

fn format_pull_error(bin: &str, qualified: &str, raw: &str) -> String {
    let detail = raw.trim();
    if is_auth_pull_error(detail) && qualified.starts_with("dhi.io/") {
        format!(
            "pull failed for {qualified}: {detail}\nHint: Docker Hardened Images (dhi.io) require authentication. Run `{bin} login dhi.io` with a Docker account that has DHI access, or switch to a public image."
        )
    } else {
        format!("pull failed for {qualified}: {detail}")
    }
}

pub fn is_bind_mount_source(src: &str) -> bool {
    let s = src.trim();
    s.starts_with('/')
        || s == "."
        || s == ".."
        || s.starts_with("./")
        || s.starts_with("../")
        || s.starts_with("~/")
}

pub fn is_named_volume_source(src: &str) -> bool {
    let s = src.trim();
    !s.is_empty() && !s.contains('$') && !is_bind_mount_source(s)
}

/// Host paths that must NEVER be SELinux-relabeled (`:Z`/`:z`) because
/// relabeling system directories or runtime sockets can break host services.
pub fn is_protected_host_path(src: &str) -> bool {
    let trimmed = src.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return true;
    }
    if trimmed.ends_with(".sock") {
        return true;
    }
    const EXACT: [&str; 16] = [
        "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var",
        "/var/run", "/run", "/proc", "/sys", "/dev", "/boot", "/root",
        "/home", "/tmp",
    ];
    if EXACT.contains(&trimmed) {
        return true;
    }
    const PREFIXES: [&str; 9] = [
        "/etc/", "/usr/", "/bin/", "/sbin/", "/lib/", "/lib64/",
        "/proc/", "/sys/", "/dev/",
    ];
    if PREFIXES.iter().any(|p| trimmed.starts_with(p)) {
        return true;
    }
    if trimmed.starts_with("/var/run/") || trimmed.starts_with("/run/") {
        return true;
    }
    false
}

/// Apply `:Z` SELinux relabeling to a short-syntax bind mount spec when
/// running on an SELinux-enforcing host, unless it is a named volume,
/// a protected system path, or already carries a `Z`/`z`/`relabel=` option.
pub fn apply_selinux_label_to_volume_spec(spec: &str, selinux: bool) -> String {
    if !selinux {
        return spec.to_string();
    }
    let trimmed = spec.trim();
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() < 2 {
        return spec.to_string();
    }
    let host = parts[0].trim();
    let container = parts[1].trim();
    if host.is_empty() || container.is_empty() {
        return spec.to_string();
    }
    if !is_bind_mount_source(host) || is_protected_host_path(host) {
        return spec.to_string();
    }
    let opts = if parts.len() >= 3 { parts[2..].join(":") } else { String::new() };
    let existing: Vec<&str> = opts.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    if existing.iter().any(|o| *o == "Z" || *o == "z" || o.starts_with("relabel=")) {
        return spec.to_string();
    }
    let new_opts = if existing.is_empty() {
        "Z".to_string()
    } else {
        format!("{},Z", existing.join(","))
    };
    format!("{host}:{container}:{new_opts}")
}

pub fn generate_compose_yaml_with_opts(
    name: &str,
    image: &str,
    ports: &[PortMapping],
    volumes: &[VolumeMapping],
    env: &[EnvVar],
    restart_policy: &str,
    selinux: bool,
) -> String {
    let mut service = serde_yaml::Mapping::new();
    service.insert(sv("image"), sv(&qualify_image(image)));
    service.insert(sv("container_name"), sv(name));
    let rp = if restart_policy.trim().is_empty() { "unless-stopped" } else { restart_policy };
    service.insert(sv("restart"), sv(rp));
    if !ports.is_empty() {
        let mut seq = serde_yaml::Sequence::new();
        for p in ports {
            let proto = if p.proto.is_empty() { "tcp".to_string() } else { p.proto.clone() };
            seq.push(sv(&format!("{}:{}/{}", p.host, p.container, proto)));
        }
        service.insert(sv("ports"), serde_yaml::Value::Sequence(seq));
    }
    let mut named_vols: Vec<String> = Vec::new();
    if !volumes.is_empty() {
        let mut seq = serde_yaml::Sequence::new();
        for v in volumes {
            let host = v.host.trim();
            let container = v.container.trim();
            if is_named_volume_source(host) && !named_vols.iter().any(|x| x == host) {
                named_vols.push(host.to_string());
            }
            let mode = v.mode.as_deref().map(str::trim).unwrap_or("");
            let raw_spec = if !mode.is_empty() && mode != "none" && mode != "auto" {
                format!("{host}:{container}:{mode}")
            } else {
                format!("{host}:{container}")
            };
            let final_spec = if mode == "none" {
                raw_spec
            } else {
                apply_selinux_label_to_volume_spec(&raw_spec, selinux)
            };
            seq.push(sv(&final_spec));
        }
        service.insert(sv("volumes"), serde_yaml::Value::Sequence(seq));
    }
    if !env.is_empty() {
        let mut m = serde_yaml::Mapping::new();
        for e in env { m.insert(sv(&e.key), sv(&e.value)); }
        service.insert(sv("environment"), serde_yaml::Value::Mapping(m));
    }
    let mut services = serde_yaml::Mapping::new();
    services.insert(sv(name), serde_yaml::Value::Mapping(service));
    let mut root = serde_yaml::Mapping::new();
    root.insert(sv("services"), serde_yaml::Value::Mapping(services));
    if !named_vols.is_empty() {
        let mut top_vols = serde_yaml::Mapping::new();
        for nv in named_vols {
            top_vols.insert(sv(&nv), serde_yaml::Value::Mapping(serde_yaml::Mapping::new()));
        }
        root.insert(sv("volumes"), serde_yaml::Value::Mapping(top_vols));
    }
    serde_yaml::to_string(&serde_yaml::Value::Mapping(root)).unwrap_or_else(|_| "services: {}\n".into())
}

#[allow(dead_code)]
pub fn generate_compose_yaml(
    name: &str,
    image: &str,
    ports: &[PortMapping],
    volumes: &[VolumeMapping],
    env: &[EnvVar],
    restart_policy: &str,
) -> String {
    generate_compose_yaml_with_opts(name, image, ports, volumes, env, restart_policy, util::selinux_enforcing())
}
fn sv(s: &str) -> serde_yaml::Value { serde_yaml::Value::String(s.to_string()) }

#[allow(dead_code)]
pub fn count_services(yaml: &str) -> usize {
    if let Ok(v) = serde_yaml::from_str::<serde_yaml::Value>(yaml) {
        if let Some(s) = v.get("services").and_then(|x| x.as_mapping()) { return s.len(); }
    }
    0
}

pub fn stack_dir(state: &AppState, name: &str) -> PathBuf {
    state.config.stacks_dir.join(name)
}

pub fn save_stack(state: &AppState, name: &str, engine: &str, owner: &str, yaml: &str) -> ApiResult<PathBuf> {
    validate_stack_name(name)?;
    let dir = stack_dir(state, name);
    std::fs::create_dir_all(&dir).map_err(|e| ApiErr::internal(e.to_string()))?;
    std::fs::write(dir.join("compose.yaml"), yaml).map_err(|e| ApiErr::internal(e.to_string()))?;
    let meta = StackMeta { engine: engine.to_string(), owner: owner.to_string() };
    let _ = std::fs::write(meta_path(&dir), serde_json::to_string(&meta).unwrap_or_default());
    Ok(dir)
}

pub fn read_meta(dir: &Path) -> StackMeta {
    if let Ok(s) = std::fs::read_to_string(meta_path(dir)) {
        if let Ok(m) = serde_json::from_str::<StackMeta>(&s) { return m; }
    }
    StackMeta { engine: "docker".into(), owner: "root".into() }
}

/// Run `<engine> compose` for a stack directory, hopping to the owning user
/// for rootless Podman stacks when needed.
pub async fn compose_cmd(state: &AppState, dir: &Path, engine: &str, owner: &str, args: &[&str]) -> String {
    compose_cmd_status(state, dir, engine, owner, args).await.0
}

fn parse_bind_source(spec: &str, stack_dir: &Path) -> Option<PathBuf> {
    let spec = spec.trim();
    if spec.is_empty() {
        return None;
    }
    let src = spec.split(':').next()?.trim();
    if src.is_empty() || src.contains('$') {
        return None;
    }
    if src.starts_with('/') {
        Some(PathBuf::from(src))
    } else if src == "." || src == ".." || src.starts_with("./") || src.starts_with("../") {
        Some(stack_dir.join(src))
    } else {
        // Named volume (e.g. `pgdata:/var/lib/postgresql/data`).
        None
    }
}

pub fn bind_mount_host_paths(yaml: &str, stack_dir: &Path) -> Vec<PathBuf> {
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return Vec::new();
    };
    let Some(services) = doc.get("services").and_then(|v| v.as_mapping()) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = Vec::new();
    for (_, svc) in services {
        let Some(vols) = svc.get("volumes").and_then(|v| v.as_sequence()) else {
            continue;
        };
        for v in vols {
            let candidate = if let Some(s) = v.as_str() {
                parse_bind_source(s, stack_dir)
            } else if let Some(m) = v.as_mapping() {
                let kind = m.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if kind.eq_ignore_ascii_case("bind") {
                    m.get("source")
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_bind_source(s, stack_dir))
                } else {
                    None
                }
            } else {
                None
            };
            if let Some(p) = candidate {
                if !paths.iter().any(|seen| seen == &p) {
                    paths.push(p);
                }
            }
        }
    }
    paths
}

/// Parse a stack `.env` file into key -> value pairs.
pub fn parse_env_content(raw: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let stripped = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        let Some((k, v)) = stripped.split_once('=') else { continue };
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let mut val = v.trim().to_string();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = val[1..val.len() - 1].to_string();
        }
        map.insert(key.to_string(), val);
    }
    map
}

pub fn load_env_file(dir: &Path) -> std::collections::HashMap<String, String> {
    match std::fs::read_to_string(dir.join(".env")) {
        Ok(raw) => parse_env_content(&raw),
        Err(_) => std::collections::HashMap::new(),
    }
}

/// Interpolate Docker Compose `${VAR}`, `${VAR:-default}`, `${VAR-default}`,
/// `${VAR:?err}`, and `$$` escapes using the provided env map.
pub fn interpolate_env(input: &str, vars: &std::collections::HashMap<String, String>) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'$' {
                out.push('$');
                i += 2;
                continue;
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                if let Some(rel_end) = input[i + 2..].find('}') {
                    let expr = &input[i + 2..i + 2 + rel_end];
                    let resolved = if let Some((name, def)) = expr.split_once(":-") {
                        vars.get(name.trim())
                            .filter(|v| !v.is_empty())
                            .cloned()
                            .unwrap_or_else(|| def.to_string())
                    } else if let Some((name, def)) = expr.split_once('-') {
                        vars.get(name.trim())
                            .cloned()
                            .unwrap_or_else(|| def.to_string())
                    } else if let Some((name, _)) = expr.split_once(":?") {
                        vars.get(name.trim()).cloned().unwrap_or_default()
                    } else if let Some((name, _)) = expr.split_once('?') {
                        vars.get(name.trim()).cloned().unwrap_or_default()
                    } else {
                        vars.get(expr.trim()).cloned().unwrap_or_default()
                    };
                    out.push_str(&resolved);
                    i = i + 2 + rel_end + 1;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn ensure_bind_mount_dirs(yaml: &str, stack_dir: &Path, owner: &str) {
    let env_vars = load_env_file(stack_dir);
    let expanded = if env_vars.is_empty() {
        yaml.to_string()
    } else {
        interpolate_env(yaml, &env_vars)
    };
    let owner_ids = if util::is_root() && owner != "root" {
        util::uid_gid_for_user(owner)
    } else {
        None
    };
    for path in bind_mount_host_paths(&expanded, stack_dir) {
        if path.exists() {
            continue;
        }
        // Track newly created directories so we can hand ownership to rootless stack owners.
        let mut to_chown: Vec<PathBuf> = Vec::new();
        if owner_ids.is_some() {
            let mut cur = path.as_path();
            while !cur.exists() {
                if cur == Path::new("/") {
                    break;
                }
                to_chown.push(cur.to_path_buf());
                match cur.parent() {
                    Some(parent) => cur = parent,
                    None => break,
                }
            }
        }
        if let Err(e) = std::fs::create_dir_all(&path) {
            tracing::warn!(path = %path.display(), error = %e, "failed to create bind-mount host directory");
            continue;
        }
        if let Some((uid, gid)) = owner_ids {
            if !to_chown.is_empty() {
                let spec = format!("{uid}:{gid}");
                for created in to_chown.into_iter().rev() {
                    let _ = std::process::Command::new("chown")
                        .arg(&spec)
                        .arg(&created)
                        .status();
                }
            }
        }
    }
}

/// Apply `:Z` SELinux labels to non-protected bind mounts in a multi-service
/// compose YAML string when SELinux is enforcing.
pub fn apply_selinux_to_compose_yaml(yaml: &str, selinux: bool) -> String {
    if !selinux {
        return yaml.to_string();
    }
    let Ok(mut doc) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return yaml.to_string();
    };
    let Some(services) = doc.get_mut("services").and_then(|v| v.as_mapping_mut()) else {
        return yaml.to_string();
    };
    let mut changed = false;
    for (_, svc) in services.iter_mut() {
        let Some(vols) = svc.get_mut("volumes").and_then(|v| v.as_sequence_mut()) else {
            continue;
        };
        for v in vols.iter_mut() {
            if let Some(s) = v.as_str() {
                let updated = apply_selinux_label_to_volume_spec(s, true);
                if updated != s {
                    *v = serde_yaml::Value::String(updated);
                    changed = true;
                }
            }
        }
    }
    if changed {
        serde_yaml::to_string(&doc).unwrap_or_else(|_| yaml.to_string())
    } else {
        yaml.to_string()
    }
}

/// Same as [`compose_cmd`], but also reports whether the command succeeded,
/// so callers can avoid claiming a deploy worked when the engine is absent
/// or `compose up` failed.
pub async fn compose_cmd_status(state: &AppState, dir: &Path, engine: &str, owner: &str, args: &[&str]) -> (String, bool) {
    compose_cmd_with_progress(state, dir, engine, owner, args, None).await
}

pub async fn compose_cmd_with_progress(
    state: &AppState,
    dir: &Path,
    engine: &str,
    owner: &str,
    args: &[&str],
    progress: Option<tokio::sync::mpsc::UnboundedSender<String>>,
) -> (String, bool) {
    let emit = |msg: String| {
        if let Some(tx) = &progress {
            let _ = tx.send(msg);
        }
    };
    let file = compose_file(dir).unwrap_or_else(|| dir.join("compose.yaml"));
    if args.first() == Some(&"up") {
        if let Ok(yaml) = std::fs::read_to_string(&file) {
            ensure_bind_mount_dirs(&yaml, dir, owner);
        }
    }
    let bin = engine.to_string(); // docker | podman
    let mut full_args: Vec<String> = vec!["compose".into(), "-f".into(), file.to_string_lossy().into()];
    if dir.join(".env").is_file() {
        full_args.push("--env-file".into());
        full_args.push(dir.join(".env").to_string_lossy().into());
    }
    full_args.extend(args.iter().map(|s| s.to_string()));
    let arg_refs: Vec<&str> = full_args.iter().map(|s| s.as_str()).collect();

    let needs_hop = !util::is_root() && owner != "root" && util::current_uid() != util::uid_for_user(owner).unwrap_or(u32::MAX);
    let (out, err, ok) = if needs_hop || (util::is_root() && owner != "root") {
        if let Some(uid) = util::uid_for_user(owner) {
            if let Some(sudo) = util::which("sudo") {
                let mut c = tokio::process::Command::new(sudo);
                c.current_dir(dir)
                    .arg("-n").arg("-u").arg(owner)
                    .env("XDG_RUNTIME_DIR", format!("/run/user/{uid}"))
                    .env("HOME", format!("/home/{owner}"))
                    .arg(&bin).args(&arg_refs);
                util::run_capture(&mut c, 600).await
            } else {
                run_direct_in(dir, &bin, &arg_refs).await
            }
        } else { run_direct_in(dir, &bin, &arg_refs).await }
    } else {
        run_direct_in(dir, &bin, &arg_refs).await
    };
    let _ = state;
    if ok {
        let combined = format!("{out}{err}");
        for line in combined.lines().filter(|l| !l.trim().is_empty()) {
            emit(line.to_string());
        }
        return (out, true);
    }
    let mut combined = format!("{out}{err}");
    let lower = combined.to_lowercase();
    // Docker without socket access (user not in the `docker` group): retry via `sudo -n`.
    if bin == "docker" && !util::is_root() && lower.contains("permission denied")
        && (lower.contains("docker daemon socket") || lower.contains("docker.sock"))
    {
        if let Some(sudo) = util::which("sudo") {
            let mut c = tokio::process::Command::new(sudo);
            c.current_dir(dir).arg("-n").arg("docker").args(&arg_refs);
            let (o2, e2, ok2) = util::run_capture(&mut c, 600).await;
            if ok2 { return (o2, true); }
            combined = format!("{combined}\n[sudo retry] {o2}{e2}");
        }
    }
    // Legacy standalone docker-compose (v1) when the `docker compose` plugin is missing.
    if bin == "docker" && util::which("docker-compose").is_some()
        && (lower.contains("is not a docker command") || lower.contains("unknown command")
            || lower.contains("unknown shorthand flag"))
    {
        let mut c = tokio::process::Command::new("docker-compose");
        c.current_dir(dir).args(&arg_refs[1..]);
        let (o2, e2, ok2) = util::run_capture(&mut c, 600).await;
        if ok2 { return (o2, true); }
        combined = format!("{combined}\n[docker-compose retry] {o2}{e2}");
    }
    // Pure Podman (e.g. Rocky Linux 10 / Podman 6 without podman-compose or docker-compose)
    // fails with "looking up compose provider failed". Fall back cleanly to direct
    // `<engine> run` / `stop` / `restart` / `pull` / `rm` for services defined in compose.yaml.
    let missing_compose = combined.contains("looking up compose provider failed")
        || combined.contains("is not a docker command")
        || combined.contains("unknown command")
        || combined.contains("unknown shorthand flag")
        || combined.contains("compose: command not found")
        // A missing env file or socket during down is not a missing Compose provider.
        || (args.first() != Some(&"down") && combined.contains("No such file or directory"));
    if missing_compose && util::which(&bin).is_some() {
        let stack_name = dir
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "stack".into());
        let yaml = std::fs::read_to_string(&file).unwrap_or_default();
        if let Some(res) = direct_compose_fallback(&bin, owner, dir, &stack_name, &yaml, args, progress).await {
            return res;
        }
    }
    (combined, false)
}

async fn run_for_owner(bin: &str, owner: &str, dir: &Path, args: &[String]) -> (String, String, bool) {
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    if owner != "root" && util::current_uid() != util::uid_for_user(owner).unwrap_or(u32::MAX) {
        if let (Some(uid), Some(sudo)) = (util::uid_for_user(owner), util::which("sudo")) {
            let mut c = tokio::process::Command::new(sudo);
            if dir.is_dir() {
                c.current_dir(dir);
            }
            c.arg("-n")
                .arg("-u")
                .arg(owner)
                .env("XDG_RUNTIME_DIR", format!("/run/user/{uid}"))
                .env("HOME", format!("/home/{owner}"))
                .arg(bin)
                .args(&arg_refs);
            return util::run_capture(&mut c, 600).await;
        }
    }
    let mut c = tokio::process::Command::new(bin);
    if dir.is_dir() {
        c.current_dir(dir);
    }
    c.args(&arg_refs);
    util::run_capture(&mut c, 600).await
}

fn parse_depends_on(svc_val: &serde_yaml::Value) -> Vec<(String, bool)> {
    let mut deps = Vec::new();
    let Some(dep_val) = svc_val.get("depends_on") else { return deps };
    if let Some(seq) = dep_val.as_sequence() {
        for item in seq {
            if let Some(s) = item.as_str() {
                deps.push((s.to_string(), false));
            }
        }
    } else if let Some(map) = dep_val.as_mapping() {
        for (k, v) in map {
            if let Some(ks) = k.as_str() {
                let want_healthy = v.get("condition")
                    .and_then(|c| c.as_str())
                    .is_some_and(|c| c == "service_healthy");
                deps.push((ks.to_string(), want_healthy));
            }
        }
    }
    deps
}

/// Topologically order Compose services so `depends_on` targets start first.
fn order_services_by_depends_on(services: &serde_yaml::Mapping) -> Vec<String> {
    let all_names: Vec<String> = services
        .keys()
        .filter_map(|k| k.as_str().map(|s| s.to_string()))
        .collect();
    let mut ordered = Vec::with_capacity(all_names.len());
    let mut visited = std::collections::HashSet::new();
    let mut visiting = std::collections::HashSet::new();

    fn visit(
        name: &str,
        services: &serde_yaml::Mapping,
        visited: &mut std::collections::HashSet<String>,
        visiting: &mut std::collections::HashSet<String>,
        ordered: &mut Vec<String>,
    ) {
        if visited.contains(name) || visiting.contains(name) {
            return;
        }
        visiting.insert(name.to_string());
        if let Some(svc_val) = services.get(serde_yaml::Value::String(name.to_string())) {
            for (dep, _) in parse_depends_on(svc_val) {
                if services.contains_key(serde_yaml::Value::String(dep.clone())) {
                    visit(&dep, services, visited, visiting, ordered);
                }
            }
        }
        visiting.remove(name);
        visited.insert(name.to_string());
        ordered.push(name.to_string());
    }

    for n in &all_names {
        visit(n, services, &mut visited, &mut visiting, &mut ordered);
    }
    ordered
}

fn resolve_volume_spec_for_run(spec: &str, dir: &Path, apply_selinux: bool) -> String {
    let trimmed = spec.trim();
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() < 2 {
        return trimmed.to_string();
    }
    let raw_host = parts[0].trim();
    let container = parts[1].trim();
    let opts = if parts.len() >= 3 { Some(parts[2..].join(":")) } else { None };
    let host_resolved = if raw_host == "." || raw_host == ".." || raw_host.starts_with("./") || raw_host.starts_with("../") {
        dir.join(raw_host).to_string_lossy().into_owned()
    } else {
        raw_host.to_string()
    };
    let rebuilt = match opts {
        Some(o) if !o.is_empty() => format!("{host_resolved}:{container}:{o}"),
        _ => format!("{host_resolved}:{container}"),
    };
    apply_selinux_label_to_volume_spec(&rebuilt, apply_selinux)
}

fn yaml_scalar_to_string(val: &serde_yaml::Value) -> String {
    match val {
        serde_yaml::Value::String(s) => s.clone(),
        serde_yaml::Value::Bool(b) => b.to_string(),
        serde_yaml::Value::Number(n) => n.to_string(),
        serde_yaml::Value::Null => String::new(),
        other => serde_yaml::to_string(other).unwrap_or_default().trim().to_string(),
    }
}

fn service_container_name(stack_name: &str, svc_key: &str, svc_val: &serde_yaml::Value, total_services: usize) -> String {
    if let Some(explicit) = svc_val.get("container_name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        return explicit.trim().to_string();
    }
    if total_services <= 1 {
        svc_key.to_string()
    } else {
        format!("{stack_name}-{svc_key}")
    }
}

async fn find_project_container_ids(
    bin: &str,
    owner: &str,
    dir: &Path,
    stack_name: &str,
    service_filter: Option<&str>,
) -> Result<Vec<String>, String> {
    let normalized = normalize_project_name(stack_name);
    let mut projects = vec![stack_name.to_string()];
    if normalized != stack_name {
        projects.push(normalized);
    }
    let mut ids: Vec<String> = Vec::new();
    for project in &projects {
        let mut ps_args = vec![
            "ps".into(),
            "-aq".into(),
            "--filter".into(),
            format!("label=com.docker.compose.project={project}"),
        ];
        if let Some(svc) = service_filter {
            ps_args.push("--filter".into());
            ps_args.push(format!("label=com.docker.compose.service={svc}"));
        }
        let (found, err, ok) = run_for_owner(bin, owner, dir, &ps_args).await;
        if !ok {
            return Err(format!("{found}{err}"));
        }
        for id in found.split_whitespace() {
            if !ids.iter().any(|seen| seen == id) {
                ids.push(id.to_string());
            }
        }
    }
    Ok(ids)
}

async fn direct_compose_fallback(
    bin: &str,
    owner: &str,
    dir: &Path,
    stack_name: &str,
    yaml: &str,
    args: &[&str],
    progress: Option<tokio::sync::mpsc::UnboundedSender<String>>,
) -> Option<(String, bool)> {
    let emit = |msg: &str| {
        if let Some(tx) = &progress {
            let _ = tx.send(msg.to_string());
        }
    };
    let env_vars = load_env_file(dir);
    let expanded_yaml = if env_vars.is_empty() {
        yaml.to_string()
    } else {
        interpolate_env(yaml, &env_vars)
    };
    let doc: serde_yaml::Value = serde_yaml::from_str(&expanded_yaml).ok()?;
    let services = doc.get("services")?.as_mapping()?;
    let cmd = args.first().copied().unwrap_or("");
    let target_service: Option<&str> = match cmd {
        "up" => args.iter().skip(1).find(|a| !a.starts_with('-')).copied(),
        "stop" | "restart" | "pull" => args.get(1).copied().filter(|a| !a.starts_with('-')),
        _ => None,
    };
    let mut log = Vec::new();
    let project_net = format!("{}_default", normalize_project_name(stack_name));

    match cmd {
        "up" => {
            let ordered = order_services_by_depends_on(services);
            let total_services = services.len();
            let apply_selinux = bin.ends_with("podman") && util::selinux_enforcing();

            // Create a per-stack user-defined bridge network so services can resolve
            // each other by service name (aardvark-dns is disabled on default `podman` bridge).
            let needs_net = ordered.iter().any(|k| {
                services
                    .get(serde_yaml::Value::String(k.clone()))
                    .and_then(|v| v.get("network_mode"))
                    .and_then(|v| v.as_str())
                    .map(|m| m != "host" && m != "none")
                    .unwrap_or(true)
            });
            let mut network_ready = false;
            if needs_net {
                let (_, _, exists) = run_for_owner(bin, owner, dir, &["network".into(), "exists".into(), project_net.clone()]).await;
                if exists {
                    network_ready = true;
                } else {
                    let (_, _, created) = run_for_owner(bin, owner, dir, &["network".into(), "create".into(), project_net.clone()]).await;
                    if created {
                        network_ready = true;
                        let msg = format!("created network {project_net}");
                        emit(&msg);
                        log.push(msg);
                    }
                }
            }

            let mut started_names: std::collections::HashMap<String, String> = std::collections::HashMap::new();
            for svc_key in &ordered {
                if let Some(only) = target_service {
                    if only != svc_key {
                        continue;
                    }
                }
                let Some(svc_val) = services.get(serde_yaml::Value::String(svc_key.clone())) else { continue };
                let svc_name = service_container_name(stack_name, svc_key, svc_val, total_services);
                let image = match svc_val.get("image").and_then(|v| v.as_str()) {
                    Some(i) if !i.is_empty() => i,
                    _ => return Some((format!("service '{svc_name}' is missing an image field"), false)),
                };
                let qualified = qualify_image(image);
                emit(&format!("pulling {qualified}..."));
                // Pull image first (best-effort so local images still work).
                let (po, pe, pok) = run_for_owner(bin, owner, dir, &["pull".into(), qualified.clone()]).await;
                if !pok {
                    let pull_err = format!("{po}{pe}");
                    let (_, _, has_local) = run_for_owner(bin, owner, dir, &["image".into(), "inspect".into(), qualified.clone()]).await;
                    if !has_local {
                        return Some((format_pull_error(bin, &qualified, &pull_err), false));
                    }
                    let warn = format!("pull warning for {qualified}: {pull_err}");
                    emit(&warn);
                    log.push(warn);
                }

                // Wait briefly for `depends_on` targets before starting dependent services.
                for (dep_key, want_healthy) in parse_depends_on(svc_val) {
                    if let Some(dep_cname) = started_names.get(&dep_key) {
                        let dep_has_hc = services
                            .get(serde_yaml::Value::String(dep_key.clone()))
                            .and_then(|v| v.get("healthcheck"))
                            .is_some();
                        if want_healthy || dep_has_hc {
                            emit(&format!("waiting for dependency {dep_key} to become ready..."));
                            for _ in 0..25 {
                                let (hs, _, hok) = run_for_owner(bin, owner, dir, &[
                                    "inspect".into(), "--format".into(), "{{if .State.Health}}{{.State.Health.Status}}{{else if .State.Running}}running{{else}}stopped{{end}}".into(),
                                    dep_cname.clone(),
                                ]).await;
                                let status = hs.trim();
                                if hok && (status == "healthy" || (!want_healthy && status == "running")) {
                                    break;
                                }
                                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            }
                        } else {
                            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        }
                    }
                }

                // Remove existing container of the same name so edits/redeploys replace cleanly.
                let _ = run_for_owner(bin, owner, dir, &["rm".into(), "-f".into(), svc_name.clone()]).await;
                let mut run_args: Vec<String> = vec![
                    "run".into(),
                    "-d".into(),
                    "--name".into(),
                    svc_name.clone(),
                    "--label".into(),
                    format!("com.docker.compose.project={stack_name}"),
                    "--label".into(),
                    format!("com.docker.compose.service={svc_key}"),
                ];

                let network_mode = svc_val.get("network_mode").and_then(|v| v.as_str()).map(str::trim);
                if let Some(nm) = network_mode.filter(|s| !s.is_empty()) {
                    run_args.push("--network".into());
                    run_args.push(nm.into());
                } else if network_ready {
                    run_args.push("--network".into());
                    run_args.push(project_net.clone());
                    run_args.push("--network-alias".into());
                    run_args.push(svc_key.clone());
                    if svc_name != *svc_key {
                        run_args.push("--network-alias".into());
                        run_args.push(svc_name.clone());
                    }
                }

                if let Some(restart) = svc_val.get("restart").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    run_args.push("--restart".into());
                    run_args.push(restart.into());
                }
                if let Some(hostname) = svc_val.get("hostname").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    run_args.push("--hostname".into());
                    run_args.push(hostname.into());
                }
                if let Some(user) = svc_val.get("user").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    run_args.push("--user".into());
                    run_args.push(user.into());
                }
                if let Some(wd) = svc_val.get("working_dir").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    run_args.push("--workdir".into());
                    run_args.push(wd.into());
                }
                if let Some(shm) = svc_val.get("shm_size") {
                    let s = yaml_scalar_to_string(shm);
                    if !s.is_empty() {
                        run_args.push("--shm-size".into());
                        run_args.push(s);
                    }
                }
                if svc_val.get("privileged").and_then(|v| v.as_bool()) == Some(true) {
                    run_args.push("--privileged".into());
                }
                if let Some(caps) = svc_val.get("cap_add").and_then(|v| v.as_sequence()) {
                    for c in caps {
                        if let Some(cs) = c.as_str().filter(|s| !s.is_empty()) {
                            run_args.push("--cap-add".into());
                            run_args.push(cs.into());
                        }
                    }
                }
                if let Some(devs) = svc_val.get("devices").and_then(|v| v.as_sequence()) {
                    for d in devs {
                        if let Some(ds) = d.as_str().filter(|s| !s.is_empty()) {
                            run_args.push("--device".into());
                            run_args.push(ds.into());
                        }
                    }
                }

                // Publish ports (skip when network_mode is host)
                if network_mode != Some("host") {
                    if let Some(ports) = svc_val.get("ports").and_then(|v| v.as_sequence()) {
                        for p in ports {
                            if let Some(ps) = p.as_str() {
                                run_args.push("-p".into());
                                run_args.push(ps.into());
                            } else if let Some(pm) = p.as_mapping() {
                                let target = pm.get("target").and_then(|x| x.as_u64());
                                let published = pm.get("published").and_then(|x| x.as_u64().or_else(|| x.as_str()?.parse().ok()));
                                let proto = pm.get("protocol").and_then(|x| x.as_str()).unwrap_or("tcp");
                                let host_ip = pm.get("host_ip").and_then(|x| x.as_str()).unwrap_or("");
                                if let (Some(pubp), Some(tgt)) = (published, target) {
                                    run_args.push("-p".into());
                                    if host_ip.is_empty() {
                                        run_args.push(format!("{pubp}:{tgt}/{proto}"));
                                    } else {
                                        run_args.push(format!("{host_ip}:{pubp}:{tgt}/{proto}"));
                                    }
                                }
                            }
                        }
                    }
                }

                // Volumes (short string and long mapping syntax)
                if let Some(vols) = svc_val.get("volumes").and_then(|v| v.as_sequence()) {
                    for v in vols {
                        if let Some(vs) = v.as_str() {
                            run_args.push("-v".into());
                            run_args.push(resolve_volume_spec_for_run(vs, dir, apply_selinux));
                        } else if let Some(vm) = v.as_mapping() {
                            let src = vm.get("source").and_then(|x| x.as_str()).unwrap_or("");
                            let tgt = vm.get("target").and_then(|x| x.as_str()).unwrap_or("");
                            let ro = vm.get("read_only").and_then(|x| x.as_bool()).unwrap_or(false);
                            if !src.is_empty() && !tgt.is_empty() {
                                let raw = if ro { format!("{src}:{tgt}:ro") } else { format!("{src}:{tgt}") };
                                run_args.push("-v".into());
                                run_args.push(resolve_volume_spec_for_run(&raw, dir, apply_selinux));
                            }
                        }
                    }
                }

                // env_file (loaded before `environment` so explicit `environment` wins)
                if let Some(ef) = svc_val.get("env_file") {
                    let mut paths = Vec::new();
                    if let Some(s) = ef.as_str() {
                        paths.push(s.to_string());
                    } else if let Some(seq) = ef.as_sequence() {
                        for item in seq {
                            if let Some(s) = item.as_str() {
                                paths.push(s.to_string());
                            } else if let Some(p) = item.get("path").and_then(|x| x.as_str()) {
                                paths.push(p.to_string());
                            }
                        }
                    }
                    for rel in paths {
                        let p = dir.join(&rel);
                        if let Ok(raw) = std::fs::read_to_string(&p) {
                            for (k, val) in parse_env_content(&raw) {
                                run_args.push("-e".into());
                                run_args.push(format!("{k}={val}"));
                            }
                        }
                    }
                }

                if let Some(env_val) = svc_val.get("environment") {
                    if let Some(map) = env_val.as_mapping() {
                        for (k, val) in map {
                            if let Some(ks) = k.as_str() {
                                let vs = yaml_scalar_to_string(val);
                                run_args.push("-e".into());
                                run_args.push(format!("{ks}={vs}"));
                            }
                        }
                    } else if let Some(seq) = env_val.as_sequence() {
                        for item in seq {
                            if let Some(s) = item.as_str() {
                                run_args.push("-e".into());
                                run_args.push(s.into());
                            }
                        }
                    }
                }

                // Healthcheck
                if let Some(hc) = svc_val.get("healthcheck").and_then(|v| v.as_mapping()) {
                    if hc.get("disable").and_then(|v| v.as_bool()) == Some(true) {
                        run_args.push("--no-healthcheck".into());
                    } else if let Some(test_val) = hc.get("test") {
                        let mut cmd_str: Option<String> = None;
                        if let Some(s) = test_val.as_str() {
                            cmd_str = Some(s.to_string());
                        } else if let Some(seq) = test_val.as_sequence() {
                            let items: Vec<&str> = seq.iter().filter_map(|x| x.as_str()).collect();
                            if items.first() == Some(&"NONE") {
                                run_args.push("--no-healthcheck".into());
                            } else if items.first() == Some(&"CMD-SHELL") && items.len() >= 2 {
                                cmd_str = Some(items[1..].join(" "));
                            } else if items.first() == Some(&"CMD") && items.len() >= 2 {
                                cmd_str = Some(items[1..].join(" "));
                            } else if !items.is_empty() {
                                cmd_str = Some(items.join(" "));
                            }
                        }
                        if let Some(cs) = cmd_str.filter(|s| !s.trim().is_empty()) {
                            run_args.push("--health-cmd".into());
                            run_args.push(cs);
                        }
                    }
                    if let Some(iv) = hc.get("interval").and_then(|v| v.as_str()) {
                        run_args.push("--health-interval".into());
                        run_args.push(iv.into());
                    }
                    if let Some(to) = hc.get("timeout").and_then(|v| v.as_str()) {
                        run_args.push("--health-timeout".into());
                        run_args.push(to.into());
                    }
                    if let Some(rt) = hc.get("retries").and_then(|v| v.as_u64()) {
                        run_args.push("--health-retries".into());
                        run_args.push(rt.to_string());
                    }
                    if let Some(sp) = hc.get("start_period").and_then(|v| v.as_str()) {
                        run_args.push("--health-start-period".into());
                        run_args.push(sp.into());
                    }
                }

                // Entrypoint
                if let Some(ep) = svc_val.get("entrypoint") {
                    if let Some(s) = ep.as_str().filter(|s| !s.is_empty()) {
                        run_args.push("--entrypoint".into());
                        run_args.push(s.into());
                    } else if let Some(seq) = ep.as_sequence() {
                        let items: Vec<String> = seq.iter().map(yaml_scalar_to_string).collect();
                        if !items.is_empty() {
                            if let Ok(json_ep) = serde_json::to_string(&items) {
                                run_args.push("--entrypoint".into());
                                run_args.push(json_ep);
                            }
                        }
                    }
                }

                run_args.push(qualified);

                // Command (appended after image)
                if let Some(cmd_val) = svc_val.get("command") {
                    if let Some(s) = cmd_val.as_str().filter(|s| !s.trim().is_empty()) {
                        for tok in s.split_whitespace() {
                            run_args.push(tok.to_string());
                        }
                    } else if let Some(seq) = cmd_val.as_sequence() {
                        for item in seq {
                            run_args.push(yaml_scalar_to_string(item));
                        }
                    }
                }

                emit(&format!("starting {svc_name}..."));
                let (ro, re, rok) = run_for_owner(bin, owner, dir, &run_args).await;
                if !rok {
                    return Some((format!("{}{}", log.join("\n"), format!("\n{ro}{re}")).trim().to_string(), false));
                }
                started_names.insert(svc_key.clone(), svc_name.clone());
                let msg = format!("started {svc_name} via {bin} run ({})", ro.trim());
                emit(&msg);
                log.push(msg);
            }
            Some((log.join("\n"), true))
        }
        "down" => {
            let ids = match find_project_container_ids(bin, owner, dir, stack_name, None).await {
                Ok(v) => v,
                Err(e) => return Some((e, false)),
            };
            for id in &ids {
                let (out, err, ok) = run_for_owner(bin, owner, dir, &["rm".into(), "-f".into(), id.clone()]).await;
                if !ok { return Some((format!("{out}{err}"), false)); }
                log.push(format!("removed {id}"));
            }
            // Best-effort cleanup of the per-stack network.
            let (_, _, net_ok) = run_for_owner(bin, owner, dir, &["network".into(), "rm".into(), project_net.clone()]).await;
            if net_ok {
                log.push(format!("removed network {project_net}"));
            }
            Some((log.join("\n"), true))
        }
        "stop" => {
            let ids = match find_project_container_ids(bin, owner, dir, stack_name, target_service).await {
                Ok(v) => v,
                Err(e) => return Some((e, false)),
            };
            if ids.is_empty() {
                return Some(("no running containers in stack".into(), true));
            }
            for id in &ids {
                let (out, err, ok) = run_for_owner(bin, owner, dir, &["stop".into(), id.clone()]).await;
                if !ok { return Some((format!("{out}{err}"), false)); }
                log.push(format!("stopped {id}"));
            }
            Some((log.join("\n"), true))
        }
        "restart" => {
            let ids = match find_project_container_ids(bin, owner, dir, stack_name, target_service).await {
                Ok(v) => v,
                Err(e) => return Some((e, false)),
            };
            if ids.is_empty() {
                return Some(("no containers to restart in stack".into(), false));
            }
            for id in &ids {
                let (out, err, ok) = run_for_owner(bin, owner, dir, &["restart".into(), id.clone()]).await;
                if !ok { return Some((format!("{out}{err}"), false)); }
                log.push(format!("restarted {id}"));
            }
            Some((log.join("\n"), true))
        }
        "pull" => {
            for (svc_key, svc_val) in services {
                let Some(key_str) = svc_key.as_str() else { continue };
                if let Some(only) = target_service {
                    if only != key_str { continue; }
                }
                let Some(image) = svc_val.get("image").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else { continue };
                let qualified = qualify_image(image);
                emit(&format!("pulling {qualified}..."));
                let (po, pe, pok) = run_for_owner(bin, owner, dir, &["pull".into(), qualified.clone()]).await;
                if !pok {
                    return Some((format_pull_error(bin, &qualified, &format!("{po}{pe}")), false));
                }
                log.push(format!("pulled {qualified}"));
            }
            Some((log.join("\n"), true))
        }
        _ => None,
    }
}

async fn run_direct_in(dir: &Path, bin: &str, args: &[&str]) -> (String, String, bool) {
    let mut c = tokio::process::Command::new(bin);
    c.current_dir(dir).args(args);
    util::run_capture(&mut c, 600).await
}

pub fn extract_services(yaml: &str) -> Vec<String> {
    if let Ok(v) = serde_yaml::from_str::<serde_yaml::Value>(yaml) {
        if let Some(s) = v.get("services").and_then(|x| x.as_mapping()) {
            return s
                .keys()
                .filter_map(|k| k.as_str().map(|s| s.to_string()))
                .collect();
        }
    }
    Vec::new()
}

pub fn read_env(state: &AppState, name: &str, redact: bool) -> ApiResult<String> {
    validate_stack_name(name)?;
    let dir = stack_dir(state, name);
    check_stack_dir(&dir)?;
    let path = dir.join(".env");
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(ApiErr::internal(e.to_string())),
    };
    if !redact {
        return Ok(raw);
    }
    let masked: Vec<String> = raw
        .lines()
        .map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                return line.to_string();
            }
            if let Some((k, _)) = line.split_once('=') {
                format!("{k}=••••••••")
            } else {
                line.to_string()
            }
        })
        .collect();
    Ok(masked.join("\n"))
}

pub fn write_env(state: &AppState, name: &str, content: &str) -> ApiResult<()> {
    validate_stack_name(name)?;
    let dir = stack_dir(state, name);
    check_stack_dir(&dir)?;
    // Validate non-empty, non-comment lines contain '='
    for (i, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, _)) = trimmed.split_once('=') else {
            return Err(ApiErr::bad(&format!("invalid .env line {}: expected KEY=VALUE", i + 1)));
        };
        let key = k.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(ApiErr::bad(&format!("invalid .env key on line {}: {key}", i + 1)));
        }
    }
    let path = dir.join(".env");
    std::fs::write(&path, content).map_err(|e| ApiErr::internal(e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub async fn stack_action(
    state: &AppState,
    name: &str,
    action: &str,
    service: Option<&str>,
) -> ApiResult<(String, bool)> {
    validate_stack_name(name)?;
    let dir = stack_dir(state, name);
    check_stack_dir(&dir)?;
    let meta = read_meta(&dir);
    let mut args: Vec<&str> = match action {
        "start" => vec!["up", "-d"],
        "stop" => vec!["stop"],
        "restart" => vec!["restart"],
        "pull" => vec!["pull"],
        "down" => vec!["down"],
        _ => return Err(ApiErr::bad("unsupported stack action")),
    };
    if let Some(svc) = service.map(str::trim).filter(|s| !s.is_empty()) {
        if !svc.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
            return Err(ApiErr::bad("invalid service name"));
        }
        if action == "down" {
            return Err(ApiErr::bad("down cannot target a single service"));
        }
        args.push(svc);
    }
    Ok(compose_cmd_status(state, &dir, &meta.engine, &meta.owner, &args).await)
}

pub fn container_belongs_to_stack(c: &ContainerInfo, stack_dir: &Path) -> bool {
    let Some(stack_name) = stack_dir.file_name().and_then(|n| n.to_str()) else { return false };
    let is_stack_file = |path: &Path| {
        path.parent() == Some(stack_dir)
            && path.file_name().and_then(|n| n.to_str()).is_some_and(|n| COMPOSE_FILES.contains(&n))
    };
    let working_dir = c.compose_working_dir.as_deref().map(Path::new);
    // Compare paths lexically. Never open a file supplied by a container label.
    if let Some(files) = &c.compose_config_files {
        let mut has_path = false;
        for entry in files.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let path = Path::new(entry);
            if path.is_absolute() {
                if is_stack_file(path) { return true; }
            } else if let Some(dir) = working_dir {
                if is_stack_file(&dir.join(path)) { return true; }
            } else {
                continue;
            }
            has_path = true;
        }
        if has_path { return false; }
    }
    if let Some(dir) = working_dir {
        return dir == stack_dir;
    }
    let normalized = normalize_project_name(stack_name);
    match c.stack.as_deref() {
        Some(st) => st == stack_name || st == normalized,
        None => false,
    }
}

pub async fn list_stacks(state: &AppState) -> Vec<StackInfo> {
    let base = &state.config.stacks_dir;
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(base) {
        Ok(e) => e,
        Err(_) => return out,
    };
    let containers = crate::collectors::containers::list_containers(state).await;
    let mut names: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.is_dir()).collect();
    names.sort();
    for dir in names {
        let Some(file) = compose_file(&dir) else { continue };
        let name = dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let yaml = std::fs::read_to_string(&file).unwrap_or_default();
        let meta = read_meta(&dir);
        let absolute_dir = std::path::absolute(&dir).unwrap_or_else(|_| dir.clone());
        let mine: Vec<&ContainerInfo> = containers
            .iter()
            .filter(|c| c.engine == meta.engine && container_belongs_to_stack(c, &absolute_dir))
            .collect();
        let container_count = mine.len();
        let running_count = mine.iter().filter(|c| c.state == "running").count();
        let unhealthy_count = mine.iter().filter(|c| c.health.as_deref() == Some("unhealthy")).count();
        let update_available = mine.iter().any(|c| c.update_available);
        let status = if mine.is_empty() {
            "stopped"
        } else if running_count == container_count {
            "running"
        } else if running_count > 0 {
            "partial"
        } else {
            "stopped"
        };
        let services = extract_services(&yaml);
        out.push(StackInfo {
            services_count: services.len(),
            path: dir.to_string_lossy().into_owned(),
            name,
            engine: meta.engine,
            owner: meta.owner,
            status: status.to_string(),
            compose_yaml: yaml,
            running_count,
            container_count,
            unhealthy_count,
            update_available,
            has_env_file: dir.join(".env").is_file(),
            services,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn qualifies_short_image_names() {
        assert_eq!(qualify_image("caddy:latest"), "docker.io/library/caddy:latest");
        assert_eq!(qualify_image("jellyfin/jellyfin:latest"), "docker.io/jellyfin/jellyfin:latest");
        assert_eq!(qualify_image("dhi/nextcloud:latest"), "dhi.io/nextcloud:latest");
        assert_eq!(qualify_image("docker.io/dhi/nextcloud:latest"), "dhi.io/nextcloud:latest");
        assert_eq!(qualify_image("dhi.io/nextcloud:latest"), "dhi.io/nextcloud:latest");
        assert_eq!(qualify_image("ghcr.io/immich-app/immich-server:release"), "ghcr.io/immich-app/immich-server:release");
        assert_eq!(qualify_image("localhost/foo:1"), "localhost/foo:1");
        assert_eq!(qualify_image("registry:5000/foo"), "registry:5000/foo");
    }
    #[test]
    fn pull_error_detection_and_hint() {
        let denied = "Error: reading manifest latest in dhi.io/nextcloud: requested access to the resource is denied";
        assert!(is_auth_pull_error(denied));
        assert!(!is_auth_pull_error("Error: connection refused"));
        let msg = format_pull_error("podman", "dhi.io/nextcloud:latest", denied);
        assert!(msg.contains("podman login dhi.io"));
        assert!(msg.contains("pull failed for dhi.io/nextcloud:latest"));
        let plain = format_pull_error("podman", "docker.io/library/nextcloud:latest", "network timeout");
        assert!(!plain.contains("dhi.io"));
    }
    #[test]
    fn generate_valid_yaml() {
        let y = generate_compose_yaml_with_opts(
            "jellyfin",
            "lscr.io/linuxserver/jellyfin:latest",
            &[PortMapping { host: 8096, container: 8096, proto: "tcp".into() }],
            &[
                VolumeMapping { host: "/data/jf".to_string(), container: "/config".into(), mode: None },
                VolumeMapping { host: "media_cache".to_string(), container: "/cache".into(), mode: None },
                VolumeMapping { host: "/etc/localtime".to_string(), container: "/etc/localtime".into(), mode: Some("ro".into()) },
            ],
            &[EnvVar { key: "TZ".into(), value: "Europe/Rome".into(), description: String::new(), required: None, generate: None }],
            "unless-stopped",
            true,
        );
        let v: serde_yaml::Value = serde_yaml::from_str(&y).unwrap();
        assert_eq!(v["services"]["jellyfin"]["image"].as_str(), Some("lscr.io/linuxserver/jellyfin:latest"));
        assert_eq!(v["services"]["jellyfin"]["container_name"].as_str(), Some("jellyfin"));
        assert_eq!(count_services(&y), 1);
        assert!(y.contains("8096:8096/tcp"));
        assert!(y.contains("/data/jf:/config:Z"), "SELinux :Z must be added to bind mounts:\n{y}");
        assert!(y.contains("media_cache:/cache") && !y.contains("media_cache:/cache:Z"), "named volume must not get :Z:\n{y}");
        assert!(y.contains("/etc/localtime:/etc/localtime:ro") && !y.contains("/etc/localtime:/etc/localtime:ro,Z"), "protected host path must not get :Z:\n{y}");
        assert!(v["volumes"]["media_cache"].is_mapping(), "named volume must declare top-level volumes:\n{y}");
    }
    #[test]
    fn selinux_and_env_interpolation_helpers() {
        assert_eq!(apply_selinux_label_to_volume_spec("/data/nc:/var/www/html", true), "/data/nc:/var/www/html:Z");
        assert_eq!(apply_selinux_label_to_volume_spec("/data/nc:/var/www/html:ro", true), "/data/nc:/var/www/html:ro,Z");
        assert_eq!(apply_selinux_label_to_volume_spec("/data/nc:/var/www/html:z", true), "/data/nc:/var/www/html:z");
        assert_eq!(apply_selinux_label_to_volume_spec("/var/run/docker.sock:/var/run/docker.sock", true), "/var/run/docker.sock:/var/run/docker.sock");
        assert_eq!(apply_selinux_label_to_volume_spec("pgdata:/var/lib/postgresql/data", true), "pgdata:/var/lib/postgresql/data");
        assert_eq!(apply_selinux_label_to_volume_spec("/data/nc:/var/www/html", false), "/data/nc:/var/www/html");

        let vars = parse_env_content("# comment\nDB_PASSWORD=\"s3cr3t\"\nUPLOAD_LOCATION=/data/immich\n");
        let expanded = interpolate_env(
            "image: ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}\nvol: ${UPLOAD_LOCATION}:/data\npw: ${DB_PASSWORD}\nlit: $$100",
            &vars,
        );
        assert!(expanded.contains("immich-server:release"));
        assert!(expanded.contains("vol: /data/immich:/data"));
        assert!(expanded.contains("pw: s3cr3t"));
        assert!(expanded.contains("lit: $100"));
    }
    #[test]
    fn stack_name_validation() {
        assert!(validate_stack_name("media-stack").is_ok());
        assert!(validate_stack_name("../etc").is_err());
        assert!(validate_stack_name("a/b").is_err());
        assert!(validate_stack_name("").is_err());
        assert!(validate_stack_name(".").is_err());
    }
    #[test]
    fn extracts_and_creates_bind_mount_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let stack_dir = dir.path().join("stack");
        std::fs::create_dir_all(&stack_dir).unwrap();
        let abs_data = dir.path().join("nextcloud/data");
        let yaml = format!(
            r#"
services:
  nextcloud:
    image: docker.io/library/nextcloud:latest
    volumes:
      - {}:/var/www/html
      - ./config:/config:ro
      - named_vol:/var/lib/data
      - ${{DATA_DIR}}:/skip
      - type: bind
        source: ./extra
        target: /extra
      - type: volume
        source: other_vol
        target: /other
"#,
            abs_data.display()
        );
        let paths = bind_mount_host_paths(&yaml, &stack_dir);
        assert_eq!(paths, vec![abs_data.clone(), stack_dir.join("./config"), stack_dir.join("./extra")]);
        ensure_bind_mount_dirs(&yaml, &stack_dir, "root");
        assert!(abs_data.is_dir());
        assert!(stack_dir.join("config").is_dir());
        assert!(stack_dir.join("extra").is_dir());
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn fake_env_direct_fallback_creates_dirs_and_guards_pull() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let fake_bin = dir.path().join("fake-engine");
        let log_file = dir.path().join("calls.log");
        // Fake engine simulating pure Podman (no compose provider) and strict statfs on -v host dirs.
        let script = r#"#!/usr/bin/env bash
set -e
echo "$*" >> "$FAKE_ENGINE_LOG"
case "$1" in
  compose)
    echo "Error: looking up compose provider failed" >&2
    exit 125
    ;;
  pull)
    img="$2"
    if [[ "$img" == *"dhi.io/nextcloud"* ]]; then
      echo "Error: reading manifest latest in dhi.io/nextcloud: requested access to the resource is denied" >&2
      exit 125
    fi
    if [[ "$img" == *"local-only"* ]]; then
      echo "Error: connection refused" >&2
      exit 125
    fi
    echo "Pulled $img"
    exit 0
    ;;
  image)
    if [[ "$2" == "inspect" && "$3" == *"local-only"* ]]; then
      exit 0
    fi
    exit 1
    ;;
  rm)
    exit 0
    ;;
  run)
    prev=""
    for arg in "$@"; do
      if [[ "$prev" == "-v" ]]; then
        host="${arg%%:*}"
        if [[ "$host" == /* ]]; then
          if [[ ! -d "$host" ]]; then
            echo "Error: statfs $host: no such file or directory" >&2
            exit 125
          fi
        fi
      fi
      prev="$arg"
    done
    echo "fake-container-id-123"
    exit 0
    ;;
esac
exit 1
"#;
        std::fs::write(&fake_bin, script).unwrap();
        let mut perms = std::fs::metadata(&fake_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_bin, perms).unwrap();

        let stack_dir = dir.path().join("stacks/nextcloud");
        std::fs::create_dir_all(&stack_dir).unwrap();
        let missing_abs = dir.path().join("opt/stacks/nextcloud/data");
        assert!(!missing_abs.exists());

        let yaml_ok = format!(
            "services:\n  nextcloud:\n    image: library/nextcloud:latest\n    volumes:\n      - {}:/var/www/html\n      - ./cfg:/config:ro\n",
            missing_abs.display()
        );
        std::fs::write(stack_dir.join("compose.yaml"), &yaml_ok).unwrap();

        // Point FAKE_ENGINE_LOG and run direct_compose_fallback + ensure_bind_mount_dirs directly
        // so we don't mutate process-global PATH across parallel tests.
        std::env::set_var("FAKE_ENGINE_LOG", &log_file);
        ensure_bind_mount_dirs(&yaml_ok, &stack_dir, "root");
        assert!(missing_abs.is_dir(), "missing absolute bind-mount dir should be created");
        assert!(stack_dir.join("cfg").is_dir(), "missing relative bind-mount dir should be created");

        let bin_str = fake_bin.to_string_lossy().into_owned();
        let (out, ok) = direct_compose_fallback(&bin_str, "root", &stack_dir, "nextcloud", &yaml_ok, &["up", "-d"], None).await.unwrap();
        assert!(ok, "expected fake deploy to succeed, got: {out}");
        assert!(out.contains("fake-container-id-123"));

        // Case 2: DHI auth failure without local image must stop before rm/run and include login hint.
        std::fs::write(&log_file, "").unwrap();
        let missing_dhi = dir.path().join("opt/stacks/dhi-app/data");
        let yaml_dhi = format!(
            "services:\n  app:\n    image: dhi/nextcloud:latest\n    volumes:\n      - {}:/var/www/html\n",
            missing_dhi.display()
        );
        ensure_bind_mount_dirs(&yaml_dhi, &stack_dir, "root");
        assert!(missing_dhi.is_dir());
        let (out, ok) = direct_compose_fallback(&bin_str, "root", &stack_dir, "dhi-app", &yaml_dhi, &["up", "-d"], None).await.unwrap();
        assert!(!ok, "expected DHI pull failure");
        assert!(out.contains("login dhi.io"), "expected dhi.io hint, got: {out}");
        let calls = std::fs::read_to_string(&log_file).unwrap();
        assert!(!calls.contains("\nrm ") && !calls.contains("\nrun "), "should not run rm/run after uncached pull failure:\n{calls}");

        // Case 3: Pull failure when image EXISTS locally should warn and still start container.
        std::fs::write(&log_file, "").unwrap();
        let missing_local = dir.path().join("opt/stacks/local-app/data");
        let yaml_local = format!(
            "services:\n  app:\n    image: local-only:1\n    volumes:\n      - {}:/data\n",
            missing_local.display()
        );
        ensure_bind_mount_dirs(&yaml_local, &stack_dir, "root");
        assert!(missing_local.is_dir());
        let (out, ok) = direct_compose_fallback(&bin_str, "root", &stack_dir, "local-app", &yaml_local, &["up", "-d"], None).await.unwrap();
        assert!(ok, "expected cached local image fallback to succeed, got: {out}");
        assert!(out.contains("pull warning"));
        assert!(out.contains("fake-container-id-123"));
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn direct_fallback_multi_service_network_depends_and_lifecycle() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let fake_bin = dir.path().join("fake-podman");
        let log_file = dir.path().join("calls.log");
        let script = r#"#!/usr/bin/env bash
set -e
echo "$*" >> "$FAKE_PODMAN_LOG"
case "$1" in
  network)
    if [[ "$2" == "exists" ]]; then exit 1; fi
    exit 0
    ;;
  pull|rm|stop|restart)
    exit 0
    ;;
  ps)
    echo "cid-db cid-app"
    exit 0
    ;;
  inspect)
    echo "healthy"
    exit 0
    ;;
  run)
    echo "cid-ok"
    exit 0
    ;;
esac
exit 1
"#;
        std::fs::write(&fake_bin, script).unwrap();
        let mut perms = std::fs::metadata(&fake_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_bin, perms).unwrap();

        let stack_dir = dir.path().join("stacks/immich");
        std::fs::create_dir_all(&stack_dir).unwrap();
        let upload_dir = dir.path().join("data/immich/library");
        std::fs::write(stack_dir.join(".env"), format!("UPLOAD_LOCATION={}\nDB_PASSWORD=topsecret\n", upload_dir.display())).unwrap();
        let yaml = r#"
services:
  app:
    image: ghcr.io/immich-app/immich-server:release
    depends_on:
      - database
    ports:
      - "2283:2283"
    volumes:
      - ${UPLOAD_LOCATION}:/data
    env_file:
      - .env
  database:
    image: ghcr.io/immich-app/postgres:19-vectorchord1.5.0
    shm_size: 128mb
    environment:
      POSTGRES_PASSWORD: ${DB_PASSWORD}
"#;
        std::env::set_var("FAKE_PODMAN_LOG", &log_file);
        ensure_bind_mount_dirs(yaml, &stack_dir, "root");
        assert!(upload_dir.is_dir(), "interpolated .env bind mount dir must be created");

        let bin_str = fake_bin.to_string_lossy().into_owned();
        let (out, ok) = direct_compose_fallback(&bin_str, "root", &stack_dir, "immich", yaml, &["up", "-d"], None).await.unwrap();
        assert!(ok, "multi-service up failed: {out}");
        let calls = std::fs::read_to_string(&log_file).unwrap();
        assert!(calls.contains("network create immich_default"), "must create stack network:\n{calls}");
        assert!(calls.contains("--network immich_default --network-alias database"), "must attach network + alias:\n{calls}");
        assert!(calls.contains("--shm-size 128mb"), "must forward shm_size:\n{calls}");
        assert!(calls.contains("POSTGRES_PASSWORD=topsecret"), "must interpolate .env:\n{calls}");
        let db_pos = calls.find("--name immich-database").expect("database started");
        let app_pos = calls.find("--name immich-app").expect("app started");
        assert!(db_pos < app_pos, "depends_on target must start before app:\n{calls}");

        // Verify stop, restart, pull, down all work on pure Podman fallback
        let (_, ok_stop) = direct_compose_fallback(&bin_str, "root", &stack_dir, "immich", yaml, &["stop"], None).await.unwrap();
        let (_, ok_restart) = direct_compose_fallback(&bin_str, "root", &stack_dir, "immich", yaml, &["restart"], None).await.unwrap();
        let (_, ok_pull) = direct_compose_fallback(&bin_str, "root", &stack_dir, "immich", yaml, &["pull"], None).await.unwrap();
        let (_, ok_down) = direct_compose_fallback(&bin_str, "root", &stack_dir, "immich", yaml, &["down"], None).await.unwrap();
        assert!(ok_stop && ok_restart && ok_pull && ok_down);
    }
    #[test]
    fn project_name_normalization_and_short_output() {
        assert_eq!(normalize_project_name("My_App.1"), "my_app1");
        assert_eq!(normalize_project_name("demo"), "demo");
        assert_eq!(short_output("  boom\n"), "boom");
        let long = short_output(&"x".repeat(600));
        assert!(long.chars().count() == 501 && long.ends_with('…'));
    }
}
