//! End-to-end integration tests for container management over mock Unix sockets.
use super::*;
use axum::{
    extract::{Path as AxPath, Query, State as AxState},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
struct MockCalls {
    log: Arc<Mutex<Vec<String>>>,
    fail_create: Arc<std::sync::atomic::AtomicBool>,
    pull_error_200: Arc<std::sync::atomic::AtomicBool>,
}

impl MockCalls {
    fn record(&self, s: impl Into<String>) {
        self.log.lock().unwrap().push(s.into());
    }
    fn snapshot(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
}

async fn spawn_mock_engine(socket_path: &std::path::Path, engine: &str, calls: MockCalls) -> tokio::task::JoinHandle<()> {
    let listener = tokio::net::UnixListener::bind(socket_path).unwrap();
    let cid = "a".repeat(64);
    let cid_exit = "b".repeat(64);
    let engine_s = engine.to_string();

    let app = Router::new()
        .route("/version", get({
            let eng = engine_s.clone();
            move || {
                let eng = eng.clone();
                async move { Json(json!({ "Version": if eng == "docker" { "27.4.1" } else { "5.4.0" } })) }
            }
        }))
        .route("/containers/json", get({
            let cid = cid.clone();
            let cid_exit = cid_exit.clone();
            let calls = calls.clone();
            move || {
                let cid = cid.clone();
                let cid_exit = cid_exit.clone();
                let calls = calls.clone();
                async move {
                    calls.record("GET /containers/json");
                    Json(json!([
                        {
                            "Id": cid,
                            "Names": ["/standalone-app"],
                            "Image": "ghcr.io/example/app:latest",
                            "State": "running",
                            "Status": "Up 2 hours (healthy)",
                            "Labels": { "org.opencontainers.image.title": "fake-stack-should-ignore" },
                            "Ports": [{ "PrivatePort": 8080, "PublicPort": 18080, "Type": "tcp", "IP": "0.0.0.0" }],
                            "Mounts": [{ "Type": "bind", "Source": "/srv/data", "Destination": "/data", "RW": true }],
                            "NetworkSettings": { "Networks": { "bridge": { "IPAddress": "172.17.0.2" } } },
                            "Created": 1700000000
                        },
                        {
                            "Id": cid_exit,
                            "Names": ["/media2-worker"],
                            "Image": "alpine:latest",
                            "State": "exited",
                            "Status": "Exited (137) 5 minutes ago",
                            "Labels": {},
                            "Ports": [],
                            "Created": 1700000100
                        }
                    ]))
                }
            }
        }))
        .route("/containers/create", post({
            let calls = calls.clone();
            move |AxState(_): AxState<()>, Query(q): Query<HashMap<String, String>>| {
                let calls = calls.clone();
                async move {
                    calls.record(format!("POST /containers/create?name={}", q.get("name").cloned().unwrap_or_default()));
                    if calls.fail_create.load(std::sync::atomic::Ordering::SeqCst) {
                        (HttpStatus::BAD_REQUEST, Json(json!({ "message": "simulated create failure" }))).into_response()
                    } else {
                        (HttpStatus::CREATED, Json(json!({ "Id": "c".repeat(64) }))).into_response()
                    }
                }
            }
        }))
        .route("/containers/{id}/json", get({
            let calls = calls.clone();
            move |AxPath(id): AxPath<String>| {
                let calls = calls.clone();
                async move {
                    calls.record(format!("GET /containers/{id}/json"));
                    Json(json!({
                        "Id": id,
                        "Name": "/standalone-app",
                        "Created": "2026-12-01T00:00:00Z",
                        "Image": "sha256:1234",
                        "State": {
                            "Status": "running",
                            "Running": true,
                            "Paused": false,
                            "Restarting": false,
                            "OOMKilled": false,
                            "Pid": 4242,
                            "ExitCode": 0,
                            "StartedAt": "2026-12-20T00:00:00Z",
                            "FinishedAt": "0001-01-01T00:00:00Z",
                            "Health": { "Status": "healthy", "FailingStreak": 0, "Log": [{ "Start": "2026-12-21T22:00:00Z", "End": "2026-12-21T22:00:01Z", "ExitCode": 0, "Output": "ok" }] }
                        },
                        "Config": {
                            "Image": "ghcr.io/example/app:latest",
                            "Env": ["TZ=UTC", "API_SECRET=top-secret-value"],
                            "Cmd": ["--serve"],
                            "Entrypoint": ["/bin/app"],
                            "WorkingDir": "/app",
                            "User": "1000",
                            "Hostname": "app1",
                            "Labels": { "app": "demo" }
                        },
                        "HostConfig": {
                            "RestartPolicy": { "Name": "unless-stopped", "MaximumRetryCount": 0 },
                            "Memory": 536870912,
                            "NanoCpus": 1000000000,
                            "NetworkMode": "bridge",
                            "Privileged": false
                        },
                        "Mounts": [{ "Type": "bind", "Source": "/srv/data", "Destination": "/data", "Mode": "rw", "RW": true }],
                        "NetworkSettings": {
                            "Networks": {
                                "bridge": { "NetworkID": "n1", "IPAddress": "172.17.0.2", "Gateway": "172.17.0.1", "MacAddress": "02:00:00:00:00:01", "Aliases": ["app"] },
                                "proxy": { "NetworkID": "n2", "IPAddress": "172.18.0.5", "Gateway": "172.18.0.1", "MacAddress": "02:00:00:00:00:02", "Aliases": ["app"] }
                            },
                            "Ports": { "8080/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "18080" }] }
                        }
                    }))
                }
            }
        }))
        .route("/containers/{id}/stats", get(|| async {
            Json(json!({
                "read": "2026-12-21T22:55:00Z",
                "cpu_stats": { "cpu_usage": { "total_usage": 200_000_000 }, "system_cpu_usage": 2_000_000_000, "online_cpus": 4 },
                "precpu_stats": { "cpu_usage": { "total_usage": 100_000_000 }, "system_cpu_usage": 1_000_000_000 },
                "memory_stats": { "usage": 134_217_728, "limit": 536_870_912, "stats": { "cache": 16_777_216 } },
                "networks": { "eth0": { "rx_bytes": 1000, "tx_bytes": 2000 } },
                "blkio_stats": { "io_service_bytes_recursive": [{ "op": "read", "value": 4096 }, { "op": "Write", "value": 8192 }] },
                "pids_stats": { "current": 9 }
            }))
        }))
        .route("/containers/{id}/top", get(|| async {
            Json(json!({ "Titles": ["PID", "CMD"], "Processes": [["1", "/bin/app --serve"]] }))
        }))
        .route("/containers/{id}/{action}", post({
            let calls = calls.clone();
            move |AxPath((id, action)): AxPath<(String, String)>| {
                let calls = calls.clone();
                async move {
                    calls.record(format!("POST /containers/{id}/{action}"));
                    HttpStatus::NO_CONTENT
                }
            }
        }))
        .route("/containers/{id}", delete({
            let calls = calls.clone();
            move |AxPath(id): AxPath<String>| {
                let calls = calls.clone();
                async move {
                    calls.record(format!("DELETE /containers/{id}"));
                    HttpStatus::NO_CONTENT
                }
            }
        }))
        .route("/networks/{net}/connect", post({
            let calls = calls.clone();
            move |AxPath(net): AxPath<String>| {
                let calls = calls.clone();
                async move {
                    calls.record(format!("POST /networks/{net}/connect"));
                    HttpStatus::OK
                }
            }
        }))
        .route("/images/create", post({
            let calls = calls.clone();
            move || {
                let calls = calls.clone();
                async move {
                    calls.record("POST /images/create");
                    if calls.pull_error_200.load(std::sync::atomic::Ordering::SeqCst) {
                        (HttpStatus::OK, "{\"error\":\"manifest unknown\"}\n").into_response()
                    } else {
                        (HttpStatus::OK, "{\"status\":\"Pull complete\"}\n").into_response()
                    }
                }
            }
        }))
        .route("/images/json", get(|| async {
            Json(json!([{ "Id": "sha256:aaa", "RepoTags": ["ghcr.io/example/app:latest"], "Created": 1700000000, "Size": 104857600, "Containers": 1 }]))
        }))
        .route("/volumes", get(|| async {
            Json(json!({ "Volumes": [{ "Name": "pgdata", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/pgdata/_data", "Scope": "local" }] }))
        }))
        .route("/volumes/create", post(|| async {
            (HttpStatus::CREATED, Json(json!({ "Name": "newvol", "Driver": "local" })))
        }))
        .route("/volumes/{name}", delete(|| async { HttpStatus::NO_CONTENT }))
        .route("/networks", get(|| async {
            Json(json!([{ "Id": "net1", "Name": "proxy-net", "Driver": "bridge", "Scope": "local", "Internal": false, "IPAM": { "Config": [{ "Subnet": "172.18.0.0/16", "Gateway": "172.18.0.1" }] }, "Containers": {} }]))
        }))
        .route("/networks/create", post(|| async {
            (HttpStatus::CREATED, Json(json!({ "Id": "net2" })))
        }))
        .route("/networks/{id}", delete(|| async { HttpStatus::NO_CONTENT }))
        .route("/system/df", get(|| async {
            Json(json!({
                "Images": [{ "Size": 1000, "Containers": 0 }],
                "Containers": [{ "SizeRw": 200, "State": "exited" }],
                "Volumes": [{ "UsageData": { "Size": 300, "RefCount": 0 } }],
                "BuildCache": [{ "Size": 400, "InUse": false }]
            }))
        }))
        .route("/images/prune", post(|| async { Json(json!({ "SpaceReclaimed": 1000 })) }))
        .route("/volumes/prune", post(|| async { Json(json!({ "SpaceReclaimed": 300 })) }))
        .route("/networks/prune", post(|| async { Json(json!({ "NetworksDeleted": ["old"] })) }))
        .route("/containers/prune", post(|| async { Json(json!({ "SpaceReclaimed": 200 })) }))
        .route("/build/prune", post(|| async { Json(json!({ "SpaceReclaimed": 400 })) }));

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    })
}

#[tokio::test]
async fn containers_inspect_stats_bulk_resources_and_recreate() {
    let (app, state) = fresh_app();
    let (_, viewer, operator) = setup_users(&app).await;
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("docker.sock");
    let calls = MockCalls::default();
    let server = spawn_mock_engine(&sock, "docker", calls.clone()).await;

    state.runtimes_cache.lock().await.push(crate::models::RuntimeInfo {
        id: "mock-docker".into(),
        engine: "docker".into(),
        scope: "system".into(),
        owner: "root".into(),
        uid: Some(0),
        socket: sock.to_string_lossy().into(),
        available: true,
        version: Some("27.4.1".into()),
        error: None,
    });
    *state.runtimes_cache_at.lock().await = Some(std::time::Instant::now());

    let cid = "a".repeat(64);
    let cid_exit = "b".repeat(64);

    // 1. List containers: includes runtimes, no fake stack from OCI title, parses health & exit code.
    let (st, _, v) = call(&app, "GET", "/api/containers", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    let list = v["containers"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert!(v["runtimes"].as_array().unwrap().len() >= 1);
    let running = list.iter().find(|c| c["id"] == cid).unwrap();
    assert!(running["stack"].is_null(), "must not invent stack from org.opencontainers.image.title");
    assert_eq!(running["health"], "healthy");
    let exited = list.iter().find(|c| c["id"] == cid_exit).unwrap();
    assert_eq!(exited["exit_code"], 137);

    // 2. Inspect: viewer gets redacted env (both typed AND raw), operator gets real value.
    let (st, _, v_insp) = call(&app, "GET", &format!("/api/containers/mock-docker/{cid}/inspect"), Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(v_insp["env_redacted"], true);
    let secret_entry = v_insp["env"].as_array().unwrap().iter().find(|e| e[0] == "API_SECRET").unwrap();
    assert_eq!(secret_entry[1], "••••••••");
    let raw_env = v_insp["raw"]["Config"]["Env"].as_array().unwrap();
    assert!(raw_env.iter().all(|x| !x.as_str().unwrap().contains("top-secret-value")));

    let (st, _, o_insp) = call(&app, "GET", &format!("/api/containers/mock-docker/{cid}/inspect"), Some(&operator), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(o_insp["env_redacted"], false);
    let secret_op = o_insp["env"].as_array().unwrap().iter().find(|e| e[0] == "API_SECRET").unwrap();
    assert_eq!(secret_op[1], "top-secret-value");

    // 3. Stats (single + batched) & Top.
    let (st, _, stats) = call(&app, "GET", &format!("/api/containers/mock-docker/{cid}/stats"), Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert!((stats["cpu_pct"].as_f64().unwrap() - 40.0).abs() < 0.1);
    assert_eq!(stats["mem_used_bytes"], 134_217_728 - 16_777_216);
    assert_eq!(stats["pids"], 9);

    let (st, _, batch) = call(&app, "GET", "/api/containers/stats", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(batch["stats"].as_array().unwrap().len(), 1); // only running container

    let (st, _, top) = call(&app, "GET", &format!("/api/containers/mock-docker/{cid}/top"), Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(top["titles"][0], "PID");

    // 4. Bulk action RBAC + execution.
    let bulk_body = json!({ "action": "restart", "targets": [{ "runtime_id": "mock-docker", "id": cid }] });
    assert_eq!(call(&app, "POST", "/api/containers/bulk", Some(&viewer), Some(bulk_body.clone())).await.0, HttpStatus::FORBIDDEN);
    let (st, _, bres) = call(&app, "POST", "/api/containers/bulk", Some(&operator), Some(bulk_body)).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(bres["ok_count"], 1);

    // 5. Pull detects HTTP 200 JSON error payload.
    calls.pull_error_200.store(true, std::sync::atomic::Ordering::SeqCst);
    let (st, _, perr) = call(&app, "POST", "/api/images/pull", Some(&operator), Some(json!({ "runtime_id": "mock-docker", "image": "alpine:bad" }))).await;
    assert_eq!(st, HttpStatus::INTERNAL_SERVER_ERROR);
    assert!(perr["error"].as_str().unwrap().contains("manifest unknown"));
    calls.pull_error_200.store(false, std::sync::atomic::Ordering::SeqCst);

    // 6. Recreate happy path.
    calls.log.lock().unwrap().clear();
    let (st, _, rres) = call(&app, "POST", &format!("/api/containers/mock-docker/{cid}/recreate"), Some(&operator), Some(json!({ "pull": true }))).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(rres["id"], "c".repeat(64));
    let hist = calls.snapshot();
    assert!(hist.iter().any(|h| h == "POST /images/create"));
    assert!(hist.iter().any(|h| h.contains("/rename")));
    assert!(hist.iter().any(|h| h.starts_with("POST /containers/create?name=standalone-app")));
    assert!(hist.iter().any(|h| h.starts_with("DELETE /containers/")));

    // 7. Recreate rollback path when create fails.
    calls.fail_create.store(true, std::sync::atomic::Ordering::SeqCst);
    calls.log.lock().unwrap().clear();
    let (st, _, _) = call(&app, "POST", &format!("/api/containers/mock-docker/{cid}/recreate"), Some(&operator), Some(json!({ "pull": false }))).await;
    assert_eq!(st, HttpStatus::INTERNAL_SERVER_ERROR);
    let hist_rb = calls.snapshot();
    let renames = hist_rb.iter().filter(|h| h.ends_with("/rename")).count();
    assert_eq!(renames, 2, "must rename to backup and restore original name on rollback: {hist_rb:?}");
    assert!(hist_rb.iter().any(|h| h.ends_with("/start")), "must restart old container on rollback");
    assert!(!hist_rb.iter().any(|h| h.starts_with("DELETE /containers/")), "must NOT delete old container on rollback");

    // 8. Images, Volumes, Networks, DF, Prune.
    let (st, _, imgs) = call(&app, "GET", "/api/images", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(imgs["images"].as_array().unwrap().len(), 1);
    let (st, _, vols) = call(&app, "GET", "/api/volumes", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(vols["volumes"].as_array().unwrap().len(), 1);
    let (st, _, nets) = call(&app, "GET", "/api/networks", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(nets["networks"].as_array().unwrap().len(), 1);
    let (st, _, df) = call(&app, "GET", "/api/system/df", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(df["runtimes"][0]["total_reclaimable_bytes"], 1000 + 200 + 300 + 400);
    assert_eq!(call(&app, "POST", "/api/system/prune", Some(&viewer), Some(json!({ "runtime_id": "mock-docker", "target": "images" }))).await.0, HttpStatus::FORBIDDEN);
    assert_eq!(call(&app, "POST", "/api/system/prune", Some(&operator), Some(json!({ "runtime_id": "mock-docker", "target": "images" }))).await.0, HttpStatus::OK);

    // 9. Compose stack prefix-matching fix & .env redaction/validation.
    let stack_dir = state.config.stacks_dir.join("media");
    std::fs::create_dir_all(&stack_dir).unwrap();
    std::fs::write(stack_dir.join("compose.yaml"), "services:\n  web:\n    image: nginx:alpine\n").unwrap();
    let c_other = crate::models::ContainerInfo {
        id: "x".into(), name: "media2-worker".into(), image: "alpine".into(), state: "running".into(),
        status: "Up".into(), engine: "docker".into(), runtime_id: "mock-docker".into(), owner: "root".into(),
        stack: None, compose_working_dir: None, compose_config_files: None, compose_service: None, health: None, exit_code: None, command: None, mounts_count: 0,
        networks: vec![], ports: vec![], created: 0, update_available: false,
    };
    assert!(!crate::compose::container_belongs_to_stack(&c_other, &stack_dir));
    let (st, _, _) = call(&app, "PUT", "/api/stacks/media/env", Some(&viewer), Some(json!({ "content": "FOO=bar" }))).await;
    assert_eq!(st, HttpStatus::FORBIDDEN);
    let (st, _, _) = call(&app, "PUT", "/api/stacks/media/env", Some(&operator), Some(json!({ "content": "INVALID LINE" }))).await;
    assert_eq!(st, HttpStatus::BAD_REQUEST);
    let (st, _, _) = call(&app, "PUT", "/api/stacks/media/env", Some(&operator), Some(json!({ "content": "SECRET=hunter2\nPORT=8080\n" }))).await;
    assert_eq!(st, HttpStatus::OK);
    let (st, _, env_v) = call(&app, "GET", "/api/stacks/media/env", Some(&viewer), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert_eq!(env_v["redacted"], true);
    assert!(!env_v["content"].as_str().unwrap().contains("hunter2"));
    let (st, _, env_o) = call(&app, "GET", "/api/stacks/media/env", Some(&operator), None).await;
    assert_eq!(st, HttpStatus::OK);
    assert!(env_o["content"].as_str().unwrap().contains("SECRET=hunter2"));
    let _ = std::fs::remove_dir_all(&stack_dir);

    server.abort();
}
