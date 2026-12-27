use crate::collectors::system::Sampler;
use crate::config::Config;
use crate::db::Db;
use crate::models::SystemSnapshot;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex};

pub use crate::collectors::updates::HostUpgradeStatus;

#[derive(Debug, Clone)]
pub struct InstallJob {
    pub lines: Vec<String>,
    pub done: bool,
    pub success: bool,
}

#[derive(Debug, Clone)]
pub struct DeployJob {
    pub events: Vec<serde_json::Value>,
    pub done: bool,
}

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    pub config: Config,
    pub http: reqwest::Client,
    pub telemetry: broadcast::Sender<String>,
    pub current: Arc<std::sync::Mutex<Option<SystemSnapshot>>>,
    pub sampler: Arc<std::sync::Mutex<Sampler>>,
    pub jobs: Arc<Mutex<HashMap<String, InstallJob>>>,
    pub deploy_jobs: Arc<Mutex<HashMap<String, DeployJob>>>,
    pub runtimes_cache: Arc<Mutex<Vec<crate::models::RuntimeInfo>>>,
    pub runtimes_cache_at: Arc<Mutex<Option<std::time::Instant>>>,
    pub container_events: broadcast::Sender<String>,
    pub terminals: Arc<crate::terminal::TerminalManager>,
    pub settings_changed: Arc<tokio::sync::Notify>,
    /// True while a DSD self-update download/replace is in flight.
    pub updating: Arc<std::sync::atomic::AtomicBool>,
    /// True while a host OS upgrade is in flight.
    pub host_updating: Arc<std::sync::atomic::AtomicBool>,
    /// Shared status of the most recent (or running) host OS upgrade.
    pub host_upgrade_status: Arc<tokio::sync::RwLock<HostUpgradeStatus>>,
    /// Test-only sudo password hook (always `None` in production). Wrapped in
    /// a shared mutex so clones of `AppState` (e.g. the router's copy) see
    /// updates made by tests holding another clone.
    pub test_sudo_password: Arc<std::sync::Mutex<Option<String>>>,
    /// Previous container CPU sample per `(runtime_id, container_id)` for
    /// accurate wall-clock delta calculation when `precpu_stats` is zeroed
    /// (`one-shot=1`) or when Podman reports non-host `system_cpu_usage`.
    pub container_cpu_samples: Arc<std::sync::Mutex<HashMap<(String, String), (u64, std::time::Instant, f64)>>>,
}

impl AppState {
    /// Verify a sudo password. In tests the deterministic `test_sudo_password`
    /// hook (or `DSD_TEST_SUDO_PASSWORD`) short-circuits real host sudo; in
    /// production this delegates to [`crate::collectors::updates::verify_sudo_password`].
    /// The password is never logged or stored.
    pub async fn verify_sudo_password(&self, password: &str) -> crate::auth::ApiResult<()> {
        crate::collectors::updates::verify_sudo_password_for_state(self, password).await
    }

    #[cfg(test)]
    pub fn set_test_sudo_password(&self, password: Option<String>) {
        if let Ok(mut guard) = self.test_sudo_password.lock() {
            *guard = password;
        }
    }

    pub fn new(db: Arc<Db>, config: Config) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .user_agent(format!("DSD/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default();
        let (tx, _) = broadcast::channel(256);
        let (ev_tx, _) = broadcast::channel(256);
        Self {
            db, config, http, telemetry: tx,
            current: Arc::new(std::sync::Mutex::new(None)),
            sampler: Arc::new(std::sync::Mutex::new(Sampler::new())),
            jobs: Arc::new(Mutex::new(HashMap::new())),
            deploy_jobs: Arc::new(Mutex::new(HashMap::new())),
            runtimes_cache: Arc::new(Mutex::new(Vec::new())),
            runtimes_cache_at: Arc::new(Mutex::new(None)),
            container_events: ev_tx,
            terminals: Arc::new(crate::terminal::TerminalManager::new()),
            settings_changed: Arc::new(tokio::sync::Notify::new()),
            updating: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            host_updating: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            host_upgrade_status: Arc::new(tokio::sync::RwLock::new(HostUpgradeStatus::default())),
            test_sudo_password: Arc::new(std::sync::Mutex::new(None)),
            container_cpu_samples: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// Auth mode persisted in settings: "always" (default), "once_per_device", or "disabled".
    pub fn auth_mode(&self) -> String {
        self.db.auth_mode_cached().into()
    }

    /// Look up or create the backing DB user row for the host account DSD runs under.
    pub fn ensure_host_user(&self) -> crate::models::UserInfo {
        let username = crate::auth::host_account_name();
        if let Some((user, _)) = self.db.get_user_by_name(&username) {
            return user;
        }
        let hash = crate::auth::hash_password(&uuid::Uuid::new_v4().to_string()).unwrap_or_default();
        if let Ok(user) = self.db.create_user(&username, &hash, "admin") {
            return user;
        }
        // Fallback in-memory admin descriptor if creation raced.
        crate::models::UserInfo {
            id: 0,
            username,
            role: "admin".into(),
            created_at: String::new(),
        }
    }

    /// Resolve the authenticated user for a request.
    /// - When `auth_mode == "disabled"`, auto-authenticates as the host admin account.
    /// - Session cookie `dsd_session`
    /// - Optional `Tailscale-User-Login` header passthrough (find-or-create admin)
    pub fn authenticate(&self, headers: &axum::http::HeaderMap) -> Option<crate::models::UserInfo> {
        if self.db.auth_mode_cached() == "disabled" {
            return Some(self.ensure_host_user());
        }
        if self.config.tailscale_auth {
            if let Some(login) = headers.get("tailscale-user-login").or_else(|| headers.get("Tailscale-User-Login")) {
                if let Ok(login) = login.to_str() {
                    if !login.trim().is_empty() && !self.db.needs_setup() {
                        let username = crate::auth::sanitize_username(login.trim());
                        if let Some((user, _)) = self.db.get_user_by_name(&username) {
                            return Some(user);
                        }
                        if let Ok(hash) = crate::auth::hash_password(&uuid::Uuid::new_v4().to_string()) {
                            if let Ok(u) = self.db.create_user(&username, &hash, "admin") {
                                self.db.audit(&username, "tailscale-auth-create", "");
                                return Some(u);
                            }
                        }
                    }
                }
            }
        }
        if let Some(tok) = crate::auth::parse_cookie(headers, "dsd_session") {
            if let Some(u) = self.db.user_for_token(&crate::auth::token_hash(&tok)) {
                return Some(u);
            }
        }
        None
    }

    pub fn require(&self, headers: &axum::http::HeaderMap, min_role: &str) -> Result<Option<crate::models::UserInfo>, crate::auth::ApiErr> {
        if self.db.auth_mode_cached() == "disabled" {
            return Ok(Some(self.ensure_host_user()));
        }
        if self.db.needs_setup() {
            // Pre-setup bootstrap window: allow everything so health probes
            // and tests work before any DB row exists.
            return Ok(self.authenticate(headers));
        }
        match self.authenticate(headers) {
            Some(u) => {
                if !crate::auth::role_ok(&u, min_role) { return Err(crate::auth::ApiErr::forbidden()); }
                Ok(Some(u))
            }
            None => Err(crate::auth::ApiErr::unauth()),
        }
    }
}
