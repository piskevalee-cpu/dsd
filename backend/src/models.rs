use serde::{Deserialize, Serialize};

pub fn now_rfc3339() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}
pub fn now_ts() -> i64 { chrono::Utc::now().timestamp() }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UserInfo {
    pub id: i64,
    pub username: String,
    pub role: String, // admin | operator | viewer
    pub created_at: String,
}
impl UserInfo {
    pub fn rank(&self) -> u8 {
        match self.role.as_str() { "admin" => 3, "operator" => 2, _ => 1 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiskInfo {
    pub name: String,
    pub mount: String,
    pub fs: String,
    pub used_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkInfo {
    pub name: String,
    pub rx_bytes_sec: u64,
    pub tx_bytes_sec: u64,
    pub rx_total: u64,
    pub tx_total: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TempInfo {
    pub label: String,
    pub celsius: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemSnapshot {
    pub timestamp: i64,
    pub hostname: String,
    #[serde(default)]
    pub os_id: String,
    pub os: String,
    pub kernel: String,
    pub uptime_secs: u64,
    pub cpu_usage_pct: f32,
    pub cpu_cores: Vec<f32>,
    pub load_avg: [f64; 3],
    pub mem_used_bytes: u64,
    pub mem_total_bytes: u64,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
    pub disks: Vec<DiskInfo>,
    pub networks: Vec<NetworkInfo>,
    pub temps: Vec<TempInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryPoint {
    pub timestamp: i64,
    pub cpu_pct: f32,
    pub mem_pct: f32,
    pub net_rx: u64,
    pub net_tx: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeInfo {
    pub id: String,
    pub engine: String, // docker | podman
    pub scope: String,  // system | rootless
    pub owner: String,
    pub uid: Option<u32>,
    pub socket: String,
    pub available: bool,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerInfo {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub engine: String,
    pub runtime_id: String,
    pub owner: String,
    pub stack: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compose_service: Option<String>,
    #[serde(skip)]
    pub compose_working_dir: Option<String>,
    #[serde(skip)]
    pub compose_config_files: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub mounts_count: usize,
    #[serde(default)]
    pub networks: Vec<String>,
    pub ports: Vec<String>,
    pub created: i64,
    pub update_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerHealthLog {
    pub start: String,
    pub end: String,
    pub exit_code: i64,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerMount {
    pub mount_type: String,
    pub source: String,
    pub destination: String,
    pub mode: String,
    pub rw: bool,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerNetworkAttachment {
    pub name: String,
    pub network_id: String,
    pub ip_address: String,
    pub gateway: String,
    pub mac_address: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerPortBinding {
    pub container_port: String,
    pub host_ip: String,
    pub host_port: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerInspect {
    pub id: String,
    pub name: String,
    pub runtime_id: String,
    pub engine: String,
    pub owner: String,
    pub image: String,
    pub image_id: String,
    pub state: String,
    pub running: bool,
    pub paused: bool,
    pub restarting: bool,
    pub oom_killed: bool,
    pub pid: i64,
    pub exit_code: i64,
    pub error: String,
    pub created: String,
    pub started_at: String,
    pub finished_at: String,
    pub restart_policy: String,
    pub restart_max_retries: i64,
    pub restart_count: i64,
    pub command: Vec<String>,
    pub entrypoint: Vec<String>,
    pub working_dir: String,
    pub user: String,
    pub hostname: String,
    pub network_mode: String,
    pub privileged: bool,
    pub memory_limit_bytes: i64,
    pub nano_cpus: i64,
    pub pids_limit: Option<i64>,
    pub health_status: Option<String>,
    pub health_failing_streak: i64,
    pub health_test: Vec<String>,
    pub health_interval_ns: i64,
    pub health_timeout_ns: i64,
    pub health_retries: i64,
    pub health_logs: Vec<ContainerHealthLog>,
    pub env: Vec<(String, String)>,
    pub env_redacted: bool,
    pub labels: std::collections::BTreeMap<String, String>,
    pub mounts: Vec<ContainerMount>,
    pub networks: Vec<ContainerNetworkAttachment>,
    pub ports: Vec<ContainerPortBinding>,
    pub raw: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerStats {
    pub runtime_id: String,
    pub id: String,
    pub cpu_pct: f64,
    pub mem_used_bytes: u64,
    pub mem_limit_bytes: u64,
    pub mem_pct: f64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub blk_read_bytes: u64,
    pub blk_write_bytes: u64,
    pub pids: u64,
    pub read_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerTop {
    pub titles: Vec<String>,
    pub processes: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageInfo {
    pub id: String,
    pub runtime_id: String,
    pub engine: String,
    pub owner: String,
    pub repo_tags: Vec<String>,
    pub repo_digests: Vec<String>,
    pub created: i64,
    pub size_bytes: u64,
    pub containers_count: i64,
    pub used_by: Vec<String>,
    pub dangling: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VolumeInfo {
    pub name: String,
    pub runtime_id: String,
    pub engine: String,
    pub owner: String,
    pub driver: String,
    pub mountpoint: String,
    pub scope: String,
    pub created_at: String,
    pub labels: std::collections::BTreeMap<String, String>,
    pub size_bytes: Option<i64>,
    pub ref_count: Option<i64>,
    pub used_by: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerNetworkInfo {
    pub id: String,
    pub name: String,
    pub runtime_id: String,
    pub engine: String,
    pub owner: String,
    pub driver: String,
    pub scope: String,
    pub internal: bool,
    pub created: String,
    pub subnets: Vec<String>,
    pub gateways: Vec<String>,
    pub containers_count: usize,
    pub container_names: Vec<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeDf {
    pub runtime_id: String,
    pub engine: String,
    pub owner: String,
    pub images_count: usize,
    pub images_size_bytes: u64,
    pub images_reclaimable_bytes: u64,
    pub containers_count: usize,
    pub containers_size_bytes: u64,
    pub containers_reclaimable_bytes: u64,
    pub volumes_count: usize,
    pub volumes_size_bytes: u64,
    pub volumes_reclaimable_bytes: u64,
    pub build_cache_bytes: u64,
    pub total_reclaimable_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BulkActionItem {
    pub runtime_id: String,
    pub id: String,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StackInfo {
    pub name: String,
    pub path: String,
    pub engine: String,
    pub owner: String,
    pub status: String, // running | partial | stopped
    pub compose_yaml: String,
    pub services_count: usize,
    #[serde(default)]
    pub running_count: usize,
    #[serde(default)]
    pub container_count: usize,
    #[serde(default)]
    pub unhealthy_count: usize,
    #[serde(default)]
    pub update_available: bool,
    #[serde(default)]
    pub has_env_file: bool,
    #[serde(default)]
    pub services: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PortMapping {
    pub host: u16,
    pub container: u16,
    #[serde(default = "default_tcp")]
    pub proto: String,
}
fn default_tcp() -> String { "tcp".into() }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VolumeMapping {
    pub host: String,
    pub container: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvVar {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generate: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogApp {
    pub id: String,
    pub name: String,
    pub tagline: String,
    pub category: String,
    pub image: String,
    pub tag: String,
    pub icon: String,
    pub ports: Vec<PortMapping>,
    pub volumes: Vec<VolumeMapping>,
    pub env: Vec<EnvVar>,
    pub recommended_engine: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compose_yaml: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub runtime_id: String,
    pub container_id: String,
    pub name: String,
    pub image: String,
    pub engine: String,
    pub local_digest: Option<String>,
    pub remote_digest: Option<String>,
    pub update_available: bool,
    pub checked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostPackages {
    pub manager: Option<String>,
    pub pending_count: u32,
    pub checked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TsPeer {
    pub id: String,
    pub hostname: String,
    pub dns_name: String,
    pub ips: Vec<String>,
    pub os: String,
    pub online: bool,
    pub direct: bool,
    pub relay: Option<String>,
    pub last_seen: Option<String>,
    pub exit_node: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TsSelf {
    pub hostname: String,
    pub dns_name: String,
    pub ips: Vec<String>,
    pub os: String,
    pub online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TailscaleStatus {
    pub installed: bool,
    pub daemon_running: bool,
    pub backend_state: String,
    pub self_node: Option<TsSelf>,
    pub auth_url: Option<String>,
    pub serve_enabled: bool,
    pub serve_url: Option<String>,
    pub peers: Vec<TsPeer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostUser {
    pub username: String,
    pub uid: u32,
    pub gid: u32,
    pub home: String,
    pub shell: String,
    pub groups: Vec<String>,
    pub linger: bool,
    pub has_podman_socket: bool,
    pub ssh_keys_count: usize,
    #[serde(default)]
    pub is_sudoer: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub id: i64,
    pub name: String,
    pub url: String,
    pub category: String,
    pub icon: String,
    pub check_enabled: bool,
    pub status: String, // up | down | unknown
    pub latency_ms: Option<u32>,
    pub uptime_24h: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemdUnit {
    pub name: String,
    pub load: String,
    pub active: String,
    pub sub: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertRule {
    pub id: i64,
    pub name: String,
    pub metric: String,
    pub operator: String,
    pub threshold: f64,
    pub duration_secs: i64,
    pub severity: String,
    pub enabled: bool,
    pub webhook_id: Option<i64>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertEvent {
    pub id: i64,
    pub rule_id: Option<i64>,
    pub name: String,
    pub message: String,
    pub value: Option<f64>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebhookConfig {
    pub id: i64,
    pub name: String,
    pub url: String,
    pub kind: String,
    pub enabled: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub id: i64,
    pub username: String,
    pub action: String,
    pub target: String,
    pub created_at: String,
}
