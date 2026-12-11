use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::{Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use indexmap::IndexMap;
use nostr_sdk::hashes::{Hash, sha256};
use nostr_sdk::{
    Alphabet, Client as NostrClient, Filter, Keys, Kind, PublicKey, RelayPoolNotification,
    SingleLetterTag, Timestamp, ToBech32,
};
use nostr_social_graph::{
    BinaryBudget, DEFAULT_PPR_BFS_WARMUP_DISTANCE, DEFAULT_PPR_DAMPING, DEFAULT_PPR_MIN_RANK_RATIO,
    GraphBuildOptions, GraphBuilderMode, NostrEvent, PropagationPolicy, ReportState, SocialGraph,
};
use nostr_social_graph_hashtree::GraphCheckpoint;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use tower_http::cors::{Any, CorsLayer};
use tracing::{error, info, warn};

pub mod follow_churn;
mod forwarding;
mod graph_crawl;
mod publisher;
mod relay_mirror;
mod snapshot_manifest;
pub use follow_churn::{
    DEFAULT_CHURN_MIN_ADD_HOURS, DEFAULT_CHURN_MIN_REMOVE_HOURS, FollowChurnEntry,
    FollowChurnTracker,
};
use forwarding::Forwarder;
pub use snapshot_manifest::{SNAPSHOT_FILES, SnapshotFile, SnapshotManifest, SnapshotStats};

pub use relay_mirror::{
    RelayMirrorConfig, allowed_pubkeys_from_graph, event_is_allowed, render_allowlist,
    run_relay_mirror,
};

// Two replaceable kinds per author fit below relays with a 100-event cap.
const MAX_GRAPH_CRAWL_AUTHORS: usize = 32;
const MAX_REPORT_CRAWL_AUTHORS: usize = 64;
const REPORT_STATE_FILE: &str = "graph-reports.bin";
const FOLLOW_CHURN_FILE: &str = "follow-churn.json";
const FORWARD_REPAIR_BACKOFF: Duration = Duration::from_secs(30);
const LIVE_ALLOWLIST_INTERVAL: Duration = Duration::from_secs(5);
const PROFILE_NAME_MAX_LENGTH: usize = 100;
const PROFILE_PICTURE_URL_MAX_LENGTH: usize = 255;
const MOBILE_DISCOVERY_ROOT: &str =
    "336f319763657d6b0e65a5b5876719e8c8dcdcf9396852be71ee26b73368b29b";
pub const DEFAULT_SOCIAL_GRAPH_ROOT: &str =
    "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";
pub const DEFAULT_RELAY_URLS: &[&str] = &[];

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, ServerError>;

#[derive(Debug, Serialize)]
struct FuseIndexJson<'a> {
    keys: [FuseIndexKey; 3],
    #[serde(serialize_with = "serialize_profile_records")]
    records: &'a IndexMap<Box<str>, ProfileRecord>,
}

#[derive(Debug, Serialize)]
struct FuseIndexKey {
    path: [&'static str; 1],
    id: &'static str,
    weight: u8,
    src: &'static str,
}

#[derive(Debug, Serialize)]
struct FuseIndexRecord<'a> {
    i: usize,
    #[serde(rename = "$")]
    fields: FuseIndexFields<'a>,
}

#[derive(Debug, Serialize)]
struct FuseIndexFields<'a> {
    #[serde(rename = "0", skip_serializing_if = "Option::is_none")]
    name: Option<FuseIndexValue<'a>>,
    #[serde(rename = "1", skip_serializing_if = "Option::is_none")]
    pubkey: Option<FuseIndexValue<'a>>,
    #[serde(rename = "2", skip_serializing_if = "Option::is_none")]
    nip05: Option<FuseIndexValue<'a>>,
}

#[derive(Debug, Serialize)]
struct FuseIndexValue<'a> {
    v: &'a str,
    n: FuseNorm,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum FuseNorm {
    Integer(u8),
    Float(f64),
}

const NO_PROFILE_TIMESTAMP: u64 = u64::MAX;

/// Compact non-pubkey profile columns stored in a single heap allocation for
/// standard 1..=4 column rows (`[pubkey, name?, nip05?, picture?]`), with a
/// lossless fallback for wider or oversized rows.
#[derive(Debug, Clone)]
enum ProfileFields {
    Packed {
        data: Box<str>,
        len1: u16,
        len2: u16,
        cols: u8,
    },
    General(Box<[Box<str>]>),
}

impl ProfileFields {
    fn from_tail(tail: &[String]) -> Self {
        let cols = tail.len() + 1;
        if cols <= 4 {
            let c1 = tail.first().map(String::as_str).unwrap_or("");
            let c2 = tail.get(1).map(String::as_str).unwrap_or("");
            let c3 = tail.get(2).map(String::as_str).unwrap_or("");
            if let (Ok(len1), Ok(len2)) = (u16::try_from(c1.len()), u16::try_from(c2.len())) {
                let mut buf = String::with_capacity(c1.len() + c2.len() + c3.len());
                buf.push_str(c1);
                buf.push_str(c2);
                buf.push_str(c3);
                return Self::Packed {
                    data: buf.into_boxed_str(),
                    len1,
                    len2,
                    cols: cols as u8,
                };
            }
        }
        Self::General(
            tail.iter()
                .map(|s| s.as_str().into())
                .collect::<Vec<Box<str>>>()
                .into_boxed_slice(),
        )
    }

    fn from_parts(name: &str, nip05: Option<&str>, picture: Option<&str>) -> Self {
        let (c2, c3, cols) = match (nip05, picture) {
            (Some(n), Some(p)) => (n, p, 4u8),
            (None, Some(p)) => ("", p, 4u8),
            (Some(n), None) => (n, "", 3u8),
            (None, None) => ("", "", 2u8),
        };
        if let (Ok(len1), Ok(len2)) = (u16::try_from(name.len()), u16::try_from(c2.len())) {
            let mut buf = String::with_capacity(name.len() + c2.len() + c3.len());
            buf.push_str(name);
            buf.push_str(c2);
            buf.push_str(c3);
            Self::Packed {
                data: buf.into_boxed_str(),
                len1,
                len2,
                cols,
            }
        } else {
            let mut parts: Vec<Box<str>> = vec![name.into()];
            if cols >= 3 {
                parts.push(c2.into());
            }
            if cols >= 4 {
                parts.push(c3.into());
            }
            Self::General(parts.into_boxed_slice())
        }
    }

    #[inline]
    fn col_count(&self) -> usize {
        match self {
            Self::Packed { cols, .. } => *cols as usize,
            Self::General(tail) => tail.len() + 1,
        }
    }

    #[inline]
    fn col(&self, index: usize) -> Option<&str> {
        match self {
            Self::Packed {
                data,
                len1,
                len2,
                cols,
            } => {
                if index == 0 || index >= *cols as usize {
                    return None;
                }
                let l1 = *len1 as usize;
                let l2 = *len2 as usize;
                match index {
                    1 => Some(&data[..l1]),
                    2 => Some(&data[l1..l1 + l2]),
                    3 => Some(&data[l1 + l2..]),
                    _ => None,
                }
            }
            Self::General(tail) => index
                .checked_sub(1)
                .and_then(|i| tail.get(i).map(Box::as_ref)),
        }
    }

    fn to_row_vec(&self, pubkey: &str, no_pictures: bool) -> Vec<String> {
        let mut total = self.col_count();
        if no_pictures {
            total = total.min(3);
            while total > 1 && self.col(total - 1).is_some_and(str::is_empty) {
                total -= 1;
            }
            if total == 1 && pubkey.is_empty() {
                total = 0;
            }
        }
        let mut row = Vec::with_capacity(total);
        if total > 0 {
            row.push(pubkey.to_owned());
        }
        for idx in 1..total {
            row.push(self.col(idx).unwrap_or("").to_owned());
        }
        row
    }
}

struct BorrowedProfileRow<'a> {
    pubkey: &'a str,
    fields: &'a ProfileFields,
}

impl Serialize for BorrowedProfileRow<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let len = self.fields.col_count();
        let mut seq = serializer.serialize_seq(Some(len))?;
        seq.serialize_element(self.pubkey)?;
        for idx in 1..len {
            seq.serialize_element(self.fields.col(idx).unwrap_or(""))?;
        }
        seq.end()
    }
}

#[derive(Debug, Clone)]
struct ProfileRecord {
    fields: ProfileFields,
    latest_timestamp: u64,
}

#[derive(Debug, Clone)]
pub struct ProfileStore {
    data_path: PathBuf,
    rows_by_pubkey: IndexMap<Box<str>, ProfileRecord>,
}

impl ProfileStore {
    pub fn load_or_default(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if path.exists() {
            Self::from_snapshot_bytes(path, &fs::read(path)?)
        } else {
            Self::from_snapshot_bytes(path, b"[]")
        }
    }

    pub fn from_snapshot_bytes(path: impl AsRef<Path>, bytes: &[u8]) -> Result<Self> {
        use serde::de::{DeserializeSeed, Deserializer, SeqAccess, Visitor};

        struct RowsVisitor;
        impl<'de> Visitor<'de> for RowsVisitor {
            type Value = IndexMap<Box<str>, ProfileRecord>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON array of profile row arrays")
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut rows_by_pubkey = IndexMap::with_capacity(seq.size_hint().unwrap_or(0));
                while let Some(row) = seq.next_element::<Vec<String>>()? {
                    if let Some((pubkey, tail)) = row.split_first() {
                        rows_by_pubkey.insert(
                            pubkey.as_str().into(),
                            ProfileRecord {
                                fields: ProfileFields::from_tail(tail),
                                latest_timestamp: NO_PROFILE_TIMESTAMP,
                            },
                        );
                    }
                }
                Ok(rows_by_pubkey)
            }
        }

        struct RowsSeed;
        impl<'de> DeserializeSeed<'de> for RowsSeed {
            type Value = IndexMap<Box<str>, ProfileRecord>;

            fn deserialize<D: Deserializer<'de>>(
                self,
                deserializer: D,
            ) -> std::result::Result<Self::Value, D::Error> {
                deserializer.deserialize_seq(RowsVisitor)
            }
        }

        let data_path = path.as_ref().to_owned();
        let mut deserializer = serde_json::Deserializer::from_slice(bytes);
        let rows_by_pubkey = RowsSeed.deserialize(&mut deserializer)?;
        deserializer.end()?;
        Ok(Self {
            data_path,
            rows_by_pubkey,
        })
    }

    pub fn profile_count(&self) -> usize {
        self.rows_by_pubkey.len()
    }

    pub fn snapshot(&self, max_bytes: Option<usize>, no_pictures: bool) -> Vec<Vec<String>> {
        let Some(max_bytes) = max_bytes else {
            return self
                .rows_by_pubkey
                .iter()
                .map(|(pubkey, record)| record.fields.to_row_vec(pubkey, no_pictures))
                .collect();
        };

        let mut current_size = 2usize;
        let mut result = Vec::new();
        for (pubkey, record) in &self.rows_by_pubkey {
            let row = record.fields.to_row_vec(pubkey, no_pictures);
            let row_size = usize::from(!result.is_empty())
                + 2
                + row.iter().map(|value| 2 + value.len()).sum::<usize>();
            if current_size + row_size > max_bytes {
                break;
            }
            current_size += row_size;
            result.push(row);
        }

        result
    }

    pub fn apply_event(&mut self, event: &NostrEvent) -> bool {
        let current_timestamp = self
            .rows_by_pubkey
            .get(event.pubkey.as_str())
            .map(|record| record.latest_timestamp)
            .filter(|&ts| ts != NO_PROFILE_TIMESTAMP);
        if current_timestamp.is_some_and(|current| event.created_at <= current) {
            return false;
        }

        let Ok(profile) = serde_json::from_str::<Value>(&event.content) else {
            return false;
        };
        let Some(profile) = profile.as_object() else {
            return false;
        };

        let canonical = canonicalize_profile(profile);
        let Some(name) = canonical.primary_name else {
            return false;
        };
        let picture = profile_picture(profile);
        let record = ProfileRecord {
            fields: ProfileFields::from_parts(
                &name,
                canonical.nip05.as_deref(),
                picture.as_deref(),
            ),
            latest_timestamp: event.created_at,
        };
        self.rows_by_pubkey
            .insert(event.pubkey.as_str().into(), record);
        true
    }

    pub fn save(&self) -> Result<()> {
        self.save_profile_rows().map(drop)
    }

    fn save_profile_rows(&self) -> Result<Vec<u8>> {
        if let Some(parent) = self.data_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = self.serialize_rows()?;
        write_profile_atomic(&self.data_path, &bytes)?;
        Ok(bytes)
    }

    pub fn write_profile_index(&self, path: impl AsRef<Path>) -> Result<()> {
        self.save_profile_index(path.as_ref()).map(drop)
    }

    fn save_profile_index(&self, path: &Path) -> Result<Vec<u8>> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = self.serialize_index()?;
        write_profile_atomic(path, &bytes)?;
        Ok(bytes)
    }

    fn serialize_rows(&self) -> Result<Vec<u8>> {
        let mut bytes = Vec::with_capacity(self.rows_by_pubkey.len().saturating_mul(128));
        serde_json::Serializer::new(&mut bytes).collect_seq(self.rows_by_pubkey.iter().map(
            |(pubkey, record)| BorrowedProfileRow {
                pubkey,
                fields: &record.fields,
            },
        ))?;
        Ok(bytes)
    }

    fn serialize_index(&self) -> Result<Vec<u8>> {
        let index = build_profile_index(&self.rows_by_pubkey);
        Ok(serde_json::to_vec(&index)?)
    }
}

/// Ask glibc to return freed heap arenas to the OS after dropping large graph
/// or snapshot buffers. No-op on non-glibc targets.
pub fn trim_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        unsafe {
            malloc_trim(0);
        }
    }
}

fn write_profile_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o666));
    }
    let mut stage = builder.tempfile_in(parent)?;
    if let Ok(metadata) = fs::metadata(path) {
        stage.as_file().set_permissions(metadata.permissions())?;
    }
    stage.write_all(bytes)?;
    stage.as_file().sync_all()?;
    stage.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

fn build_profile_index(rows: &IndexMap<Box<str>, ProfileRecord>) -> FuseIndexJson<'_> {
    FuseIndexJson {
        keys: [
            FuseIndexKey {
                path: ["name"],
                id: "name",
                weight: 1,
                src: "name",
            },
            FuseIndexKey {
                path: ["pubKey"],
                id: "pubKey",
                weight: 1,
                src: "pubKey",
            },
            FuseIndexKey {
                path: ["nip05"],
                id: "nip05",
                weight: 1,
                src: "nip05",
            },
        ],
        records: rows,
    }
}

fn serialize_profile_records<S: Serializer>(
    rows: &IndexMap<Box<str>, ProfileRecord>,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.collect_seq(
        rows.iter()
            .enumerate()
            .map(|(i, (pubkey, record))| FuseIndexRecord {
                i,
                fields: FuseIndexFields {
                    name: fuse_index_value(record.fields.col(1)),
                    pubkey: fuse_index_value(Some(pubkey.as_ref())),
                    nip05: fuse_index_value(record.fields.col(2)),
                },
            }),
    )
}

fn fuse_index_value(value: Option<&str>) -> Option<FuseIndexValue<'_>> {
    let v = value?.trim();
    (!v.is_empty()).then(|| FuseIndexValue { v, n: fuse_norm(v) })
}

fn fuse_norm(value: &str) -> FuseNorm {
    let token_count = value
        .split(' ')
        .filter(|token| !token.is_empty())
        .count()
        .max(1) as f64;
    let rounded = ((1.0 / token_count.sqrt()) * 1000.0).round() / 1000.0;
    if (rounded - 1.0).abs() < f64::EPSILON {
        FuseNorm::Integer(1)
    } else {
        FuseNorm::Float(rounded)
    }
}

/// Crawl progress, distinct from event timestamps (a quiet graph can still be fresh).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GraphFreshness {
    pub started_at: u64,
    pub last_graph_success_at: Option<u64>,
    pub last_graph_checkpoint_at: Option<u64>,
    pub checkpoint_distance: Option<u32>,
    pub checkpoint_is_partial: bool,
    pub last_full_reconciliation_at: Option<u64>,
    pub last_graph_progress_at: Option<u64>,
    pub last_live_event_at: Option<u64>,
    pub graph_since: Option<u64>,
    pub consecutive_graph_failures: u64,
    pub live_connected: bool,
    pub forwarding_enabled: bool,
    pub last_forwarded_at: Option<u64>,
    pub last_forward_reconciliation_at: Option<u64>,
    pub forwarding_failures: u64,
    pub forwarding_last_failure: Option<String>,
}

impl GraphFreshness {
    pub fn healthy_at(&self, now: u64) -> bool {
        self.live_connected
            && (!self.forwarding_enabled
                || (self.forwarding_failures == 0
                    && self
                        .last_forward_reconciliation_at
                        .is_some_and(|at| now.saturating_sub(at) < 172800)))
            && self.consecutive_graph_failures == 0
            && self
                .last_graph_success_at
                .is_some_and(|at| now.saturating_sub(at) < 7200)
            && self
                .last_full_reconciliation_at
                .is_some_and(|at| now.saturating_sub(at) < 172800)
    }
}

#[derive(Clone)]
pub struct AppState {
    graph: Arc<RwLock<SocialGraph>>,
    profiles: Arc<RwLock<ProfileStore>>,
    profile_index_path: Arc<PathBuf>,
    freshness: Arc<RwLock<GraphFreshness>>,
    churn: Arc<RwLock<FollowChurnTracker>>,
    graph_build_options: GraphBuildOptions,
    mobile_snapshot: Arc<Mutex<BTreeMap<String, MobileSnapshot>>>,
}

impl AppState {
    pub fn new_shared(
        graph: Arc<RwLock<SocialGraph>>,
        profiles: Arc<RwLock<ProfileStore>>,
        profile_index_path: impl AsRef<Path>,
    ) -> Self {
        Self::new_shared_with_churn(
            graph,
            profiles,
            profile_index_path,
            Arc::new(RwLock::new(FollowChurnTracker::default())),
        )
    }

    pub fn new_shared_with_churn(
        graph: Arc<RwLock<SocialGraph>>,
        profiles: Arc<RwLock<ProfileStore>>,
        profile_index_path: impl AsRef<Path>,
        churn: Arc<RwLock<FollowChurnTracker>>,
    ) -> Self {
        Self::new_shared_with_options(
            graph,
            profiles,
            profile_index_path,
            churn,
            default_allowlist_build_options(),
        )
    }

    pub fn new_shared_with_options(
        graph: Arc<RwLock<SocialGraph>>,
        profiles: Arc<RwLock<ProfileStore>>,
        profile_index_path: impl AsRef<Path>,
        churn: Arc<RwLock<FollowChurnTracker>>,
        graph_build_options: GraphBuildOptions,
    ) -> Self {
        Self {
            graph,
            profiles,
            profile_index_path: Arc::new(profile_index_path.as_ref().to_path_buf()),
            freshness: Arc::new(RwLock::new(GraphFreshness::default())),
            churn,
            graph_build_options,
            mobile_snapshot: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    pub fn for_tests(
        graph: SocialGraph,
        profiles: ProfileStore,
        profile_index_path: impl AsRef<Path>,
    ) -> Self {
        Self::new_shared(
            Arc::new(RwLock::new(graph)),
            Arc::new(RwLock::new(profiles)),
            profile_index_path,
        )
    }

    pub fn graph(&self) -> Arc<RwLock<SocialGraph>> {
        Arc::clone(&self.graph)
    }

    pub fn churn(&self) -> Arc<RwLock<FollowChurnTracker>> {
        Arc::clone(&self.churn)
    }

    pub fn profiles(&self) -> Arc<RwLock<ProfileStore>> {
        Arc::clone(&self.profiles)
    }

    pub fn profile_index_path(&self) -> &Path {
        self.profile_index_path.as_ref().as_path()
    }
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(root_page))
        .route("/social-graph", get(social_graph_binary))
        .route("/social-graph/mobile", get(mobile_graph_binary))
        .route("/healthz", get(health))
        .route("/allowlist", get(allowlist))
        .route("/profile-data", get(profile_data))
        .route("/profile-index", get(profile_index))
        .with_state(state)
}

pub fn build_router_with_cors(state: AppState, allow_origin: Option<&str>) -> Router {
    build_router(state).layer(graph_cors_layer(allow_origin))
}

pub fn graph_cors_layer(allow_origin: Option<&str>) -> CorsLayer {
    let cors = match allow_origin {
        Some("*") | None => CorsLayer::new().allow_origin(Any),
        Some(origin) => match HeaderValue::from_str(origin) {
            Ok(value) => CorsLayer::new().allow_origin(value),
            Err(_) => CorsLayer::new().allow_origin(Any),
        },
    };

    cors.expose_headers([
        axum::http::header::ETAG,
        axum::http::HeaderName::from_static("x-graph-root"),
    ])
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub port: u16,
    pub data_dir: PathBuf,
    pub graph_db_dir: PathBuf,
    pub legacy_graph_binary_path: Option<PathBuf>,
    pub profile_data_path: PathBuf,
    pub profile_index_path: PathBuf,
    pub root: String,
    pub relay_urls: Vec<String>,
    pub graph_builder: GraphBuilderMode,
    pub crawl_builder: GraphBuilderMode,
    pub ppr_damping: f64,
    pub ppr_min_rank_ratio: f64,
    pub ppr_bfs_warmup_distance: u32,
    pub crawl_distance: Option<u32>,
    pub report_crawl_distance: Option<u32>,
    pub profile_distance: Option<u32>,
    pub profile_limit: Option<usize>,
    pub crawl_batch_size: usize,
    pub profile_batch_size: usize,
    pub sync_interval: Duration,
    pub allow_origin: Option<String>,
}

fn default_allowlist_build_options() -> GraphBuildOptions {
    GraphBuildOptions {
        policy: PropagationPolicy {
            overmute_threshold: relay_mirror::DEFAULT_ALLOWLIST_OVERMUTE_THRESHOLD,
            ..PropagationPolicy::default()
        },
        ..GraphBuildOptions::ppr()
    }
}

fn parse_graph_builder_mode(raw: Option<String>, default: GraphBuilderMode) -> GraphBuilderMode {
    match raw {
        Some(value) => match value.parse::<GraphBuilderMode>() {
            Ok(mode) => mode,
            Err(error) => {
                warn!("invalid builder mode value; falling back to {default}: {error}");
                default
            }
        },
        None => default,
    }
}

fn parse_env_f64(name: &str, default: f64) -> f64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .unwrap_or(default)
}

fn parse_env_u32(name: &str, default: u32) -> u32 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(default)
}

impl ServerConfig {
    pub fn graph_build_options(&self, max_distance: Option<u32>) -> GraphBuildOptions {
        GraphBuildOptions {
            mode: self.graph_builder,
            max_distance,
            policy: PropagationPolicy {
                overmute_threshold: relay_mirror::DEFAULT_ALLOWLIST_OVERMUTE_THRESHOLD,
                ..PropagationPolicy::default()
            },
            ppr_damping: self.ppr_damping,
            ppr_min_rank_ratio: self.ppr_min_rank_ratio,
            ppr_bfs_warmup_distance: self.ppr_bfs_warmup_distance,
            ..GraphBuildOptions::ppr()
        }
    }

    pub fn crawl_build_options(&self, max_distance: Option<u32>) -> GraphBuildOptions {
        GraphBuildOptions {
            mode: self.crawl_builder,
            ..self.graph_build_options(max_distance)
        }
    }

    pub fn from_env() -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let data_dir = std::env::var_os("DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| cwd.join("data"));
        let graph_db_dir = std::env::var_os("SOCIAL_GRAPH_DB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("socialGraph.hashtree"));
        let legacy_graph_binary_path = std::env::var_os("LEGACY_SOCIAL_GRAPH_BINARY_PATH")
            .map(PathBuf::from)
            .or_else(|| {
                let default = data_dir.join("socialGraph.large.bin");
                default.exists().then_some(default)
            });
        let profile_data_path = data_dir.join("profileData.large.json");
        let profile_index_path = data_dir.join("profileIndex.json");

        let graph_builder = parse_graph_builder_mode(
            std::env::var("GRAPH_BUILDER")
                .ok()
                .or_else(|| std::env::var("SOCIAL_GRAPH_BUILDER").ok()),
            GraphBuilderMode::Ppr,
        );
        let crawl_builder = parse_graph_builder_mode(
            std::env::var("GRAPH_CRAWL_BUILDER")
                .ok()
                .or_else(|| std::env::var("SOCIAL_GRAPH_CRAWL_BUILDER").ok()),
            graph_builder,
        );

        Self {
            port: parse_env_u16("PORT", 3000),
            data_dir,
            graph_db_dir,
            legacy_graph_binary_path,
            profile_data_path,
            profile_index_path,
            root: std::env::var("SOCIAL_GRAPH_ROOT")
                .unwrap_or_else(|_| DEFAULT_SOCIAL_GRAPH_ROOT.to_string()),
            relay_urls: parse_relay_urls(std::env::var("RELAY_URLS").ok()),
            graph_builder,
            crawl_builder,
            ppr_damping: parse_env_f64("PPR_DAMPING", DEFAULT_PPR_DAMPING),
            ppr_min_rank_ratio: parse_env_f64("PPR_MIN_RANK_RATIO", DEFAULT_PPR_MIN_RANK_RATIO),
            ppr_bfs_warmup_distance: parse_env_u32(
                "PPR_BFS_WARMUP_DISTANCE",
                DEFAULT_PPR_BFS_WARMUP_DISTANCE,
            ),
            crawl_distance: parse_optional_distance(
                std::env::var("SOCIAL_GRAPH_CRAWL_DISTANCE")
                    .ok()
                    .or_else(|| std::env::var("CRAWL_DISTANCE").ok()),
                None,
            ),
            report_crawl_distance: parse_optional_distance(
                std::env::var("REPORT_CRAWL_DISTANCE").ok(),
                Some(2),
            ),
            profile_distance: parse_optional_distance(
                std::env::var("PROFILE_CRAWL_DISTANCE").ok(),
                None,
            ),
            profile_limit: parse_optional_usize(std::env::var("PROFILE_CRAWL_LIMIT").ok()),
            crawl_batch_size: parse_env_usize("CRAWL_BATCH_SIZE", 500),
            profile_batch_size: parse_env_usize("PROFILE_BATCH_SIZE", 100),
            sync_interval: Duration::from_millis(parse_env_u64("SYNC_INTERVAL_MS", 30_000)),
            allow_origin: std::env::var("ALLOW_ORIGIN").ok(),
        }
    }
}

fn checkpoint_error(error: impl std::fmt::Display) -> ServerError {
    ServerError::Io(std::io::Error::other(error.to_string()))
}

fn legacy_bootstrap(
    root: &str,
    graph: &SocialGraph,
    path: Option<&Path>,
) -> Result<Option<SocialGraph>> {
    let Some(path) = path.filter(|path| path.exists()) else {
        return Ok(None);
    };
    let size = graph.size();
    if size.follows != 0 || size.mutes != 0 {
        return Ok(None);
    }
    // A saved graph can contain an explicitly empty relationship row.
    // Preserve the historical bootstrap rule without exporting a populated graph.
    let state = graph.export_state();
    if !state.followed_by_user.is_empty() || !state.muted_by_user.is_empty() {
        return Ok(None);
    }
    Ok(Some(
        SocialGraph::from_binary(root, &fs::read(path)?).map_err(checkpoint_error)?,
    ))
}

fn open_producer_graph(
    root: &str,
    directory: &Path,
    legacy: Option<&Path>,
) -> Result<(GraphCheckpoint, SocialGraph)> {
    let (mut checkpoint, mut graph) =
        GraphCheckpoint::open(directory, root).map_err(checkpoint_error)?;
    if let Some(imported) = legacy_bootstrap(root, &graph, legacy)? {
        graph = imported;
        checkpoint
            .commit(&graph, |_| Ok(()))
            .map_err(checkpoint_error)?;
        info!(
            "imported graph snapshot into hashtree store {}",
            directory.display()
        );
    }
    Ok((checkpoint, graph))
}

pub fn load_or_bootstrap_graph(
    root: &str,
    graph_db_dir: impl AsRef<Path>,
    legacy_graph_binary_path: Option<&Path>,
) -> Result<SocialGraph> {
    Ok(open_producer_graph(root, graph_db_dir.as_ref(), legacy_graph_binary_path)?.1)
}

pub fn load_graph_read_only(
    root: &str,
    graph_db_dir: impl AsRef<Path>,
    legacy_graph_binary_path: Option<&Path>,
) -> Result<SocialGraph> {
    let directory = graph_db_dir.as_ref();
    let graph = if path_has_entries(directory) {
        GraphCheckpoint::open(directory, root)
            .map_err(checkpoint_error)?
            .1
    } else {
        SocialGraph::new(root)
    };
    Ok(legacy_bootstrap(root, &graph, legacy_graph_binary_path)?.unwrap_or(graph))
}

pub fn persist_graph_snapshot(
    root: &str,
    graph_db_dir: impl AsRef<Path>,
    graph: &SocialGraph,
) -> Result<()> {
    let (mut checkpoint, _) =
        GraphCheckpoint::open(graph_db_dir, root).map_err(checkpoint_error)?;
    checkpoint
        .commit(graph, |_| Ok(()))
        .map_err(checkpoint_error)?;
    Ok(())
}

fn persist_graph_checkpoint(
    config: &ServerConfig,
    checkpoint: &mut GraphCheckpoint,
    graph: &SocialGraph,
    retain_public_bytes: bool,
) -> Result<Option<Vec<u8>>> {
    let bytes = checkpoint
        .commit(graph, |size| check_checkpoint_space(&config.data_dir, size))
        .map_err(checkpoint_error)?;
    info!(
        "persisted graph snapshot to {}",
        config.graph_db_dir.display()
    );
    Ok(retain_public_bytes.then_some(bytes))
}

fn check_checkpoint_space(data_dir: &Path, size: usize) -> std::io::Result<()> {
    // Allow for filesystem block amplification while retaining both generations.
    let peak_growth = (size as u64)
        .saturating_mul(5)
        .saturating_add(32 * 1024 * 1024);
    let reserve = std::env::var("GRAPH_CHECKPOINT_MIN_FREE_BYTES")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(5 * 1024 * 1024 * 1024);
    let free = forwarding::free_bytes(data_dir).ok_or_else(|| {
        std::io::Error::other("Cannot verify graph checkpoint filesystem capacity")
    })?;
    if free.saturating_sub(reserve) < peak_growth {
        return Err(std::io::Error::other(format!(
            "Graph checkpoint would consume host reserve: free={free}, reserve={reserve}, peak_growth={peak_growth}"
        )));
    }
    Ok(())
}

fn write_graph_freshness(config: &ServerConfig, status: &GraphFreshness) -> Result<()> {
    let status_path = config.data_dir.join("graph-freshness.json");
    let temporary = config.data_dir.join("graph-freshness.json.tmp");
    fs::write(&temporary, serde_json::to_vec(status)?)?;
    fs::rename(temporary, status_path)?;
    Ok(())
}

fn load_report_state(data_dir: &Path, graph: &mut SocialGraph) {
    let path = data_dir.join(REPORT_STATE_FILE);
    let Ok(bytes) = fs::read(&path) else {
        return;
    };
    match ReportState::from_binary(&bytes) {
        Ok(state) => {
            graph.import_report_state(&state, false);
            info!(
                "loaded {} report edges ({} events, {} deletions) from {}",
                graph.report_count(),
                state.events.len(),
                state.deleted.len(),
                path.display()
            );
        }
        Err(error) => warn!(
            "ignoring unreadable report sidecar {}: {error}",
            path.display()
        ),
    }
}

fn save_report_state(data_dir: &Path, graph: &SocialGraph) -> Result<()> {
    let state = graph.export_report_state();
    let path = data_dir.join(REPORT_STATE_FILE);
    if state.events.is_empty() && state.deleted.is_empty() && !path.exists() {
        return Ok(());
    }
    let bytes = state.to_binary();
    write_profile_atomic(&path, &bytes)?;
    Ok(())
}

pub async fn run(config: ServerConfig) -> Result<()> {
    if config.relay_urls.is_empty() {
        return Err(ServerError::Io(std::io::Error::other(
            "RELAY_URLS must contain at least one Nostr relay for graph syncing",
        )));
    }
    let configured_bind = match std::env::var("BIND_ADDRESS") {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(error) => {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, error).into());
        }
    };
    let listen_address = parse_listen_address(configured_bind.as_deref(), config.port)?;
    fs::create_dir_all(&config.data_dir)?;
    // Filesystem modification time is not a successful crawl watermark. Always
    // repair all known lists on startup, also hydrating legacy revision IDs.
    let initial_graph_since = None;

    let (checkpoint, mut graph) = open_producer_graph(
        &config.root,
        &config.graph_db_dir,
        config.legacy_graph_binary_path.as_deref(),
    )?;
    load_report_state(&config.data_dir, &mut graph);
    let churn_path = config.data_dir.join(FOLLOW_CHURN_FILE);
    let mut churn_tracker = FollowChurnTracker::load_or_default(&churn_path);
    churn_tracker.prune_stale(unix_timestamp());
    let initial_churn_bridges = churn_tracker.high_churn_pubkeys(unix_timestamp());
    let profiles = ProfileStore::load_or_default(&config.profile_data_path)?;
    profiles.write_profile_index(&config.profile_index_path)?;

    info!(
        "loaded graph with {} users, {} reports, {} high-churn bridges and {} profiles (allowlist_builder={}, crawl_builder={}, crawl_distance={:?})",
        graph.size().users,
        graph.report_count(),
        initial_churn_bridges.len(),
        profiles.profile_count(),
        config.graph_builder,
        config.crawl_builder,
        config.crawl_distance
    );

    let initial_build_options = config.graph_build_options(None);
    let initial_crawl_options = config.crawl_build_options(config.crawl_distance);
    let prune =
        graph.prune_non_admitted_deep_follows(&initial_crawl_options, &initial_churn_bridges);
    if prune.cleared_follow_lists > 0 || prune.cleared_mute_lists > 0 || prune.removed_users > 0 {
        let muted_removed = graph.remove_muted_not_followed_users();
        info!(
            "startup PPR prune: cleared {} follow lists, {} mute lists, removed {} low-PPR deep users and {} unfollowed muted users (remaining {} users)",
            prune.cleared_follow_lists,
            prune.cleared_mute_lists,
            prune.removed_users,
            muted_removed,
            graph.size().users
        );
    }
    forwarding::refresh_allowlist(&graph, &initial_build_options, &initial_churn_bridges)?;
    trim_allocator();
    let graph = Arc::new(RwLock::new(graph));
    let churn = Arc::new(RwLock::new(churn_tracker));
    let profiles = Arc::new(RwLock::new(profiles));
    let state = AppState::new_shared_with_options(
        Arc::clone(&graph),
        Arc::clone(&profiles),
        &config.profile_index_path,
        Arc::clone(&churn),
        initial_build_options,
    );

    state
        .freshness
        .write()
        .expect("freshness lock poisoned")
        .started_at = unix_timestamp();
    let freshness = Arc::clone(&state.freshness);
    let client = connect_client(&config).await?;
    subscribe_live_notifications(&client).await?;
    freshness
        .write()
        .expect("freshness lock poisoned")
        .live_connected = true;

    let forwarder = Forwarder::from_env(&config.data_dir, Arc::clone(&freshness)).await?;
    let sync_forwarder = forwarder.clone();
    let sync_graph = Arc::clone(&graph);
    let sync_churn = Arc::clone(&churn);
    let sync_profiles = Arc::clone(&profiles);
    let sync_config = config.clone();
    let sync_client = client.clone();
    let sync_freshness = Arc::clone(&freshness);
    tokio::spawn(async move {
        if let Err(error) = sync_loop(
            sync_client,
            sync_config,
            checkpoint,
            sync_graph,
            sync_churn,
            sync_profiles,
            initial_graph_since,
            Arc::clone(&sync_freshness),
            sync_forwarder,
        )
        .await
        {
            sync_freshness
                .write()
                .expect("freshness lock poisoned")
                .consecutive_graph_failures += 1;
            error!("background sync failed: {error}");
        }
    });

    // Profile relay latency must not delay the graph's next crawl or publication.
    // This single worker owns durable profile files; graph publication only
    // serializes the current rows/index under one shared read lock.
    let profile_client = client.clone();
    let profile_config = config.clone();
    let profile_graph = Arc::clone(&graph);
    let profile_churn = Arc::clone(&churn);
    let profile_store = Arc::clone(&profiles);
    let profile_freshness = Arc::clone(&freshness);
    tokio::spawn(async move {
        sync_profile_loop(
            profile_client,
            profile_config,
            profile_graph,
            profile_churn,
            profile_store,
            profile_freshness,
        )
        .await;
    });

    let live_graph = Arc::clone(&graph);
    let live_churn = Arc::clone(&churn);
    let live_profiles = Arc::clone(&profiles);
    let live_config = config.clone();
    let live_client = client.clone();
    tokio::spawn(async move {
        if let Err(error) = notification_loop(
            live_client,
            live_config,
            live_graph,
            live_churn,
            live_profiles,
            Arc::clone(&freshness),
            forwarder,
        )
        .await
        {
            error!("notification loop failed: {error}");
        }
        freshness
            .write()
            .expect("freshness lock poisoned")
            .live_connected = false;
    });

    let app = build_router_with_cors(state, config.allow_origin.as_deref());
    let listener = tokio::net::TcpListener::bind(listen_address).await?;
    info!("server listening on http://{}", listener.local_addr()?);
    axum::serve(listener, app).await.map_err(ServerError::from)
}

// Containers retain their existing default; native services can select loopback
// without restricting the crawler's outbound relay connections.
fn parse_listen_address(address: Option<&str>, port: u16) -> Result<SocketAddr> {
    let ip = address
        .unwrap_or("0.0.0.0")
        .parse::<IpAddr>()
        .map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "BIND_ADDRESS must be an IPv4 or IPv6 address",
            )
        })?;
    Ok(SocketAddr::new(ip, port))
}

#[derive(Debug, Deserialize)]
struct SocialGraphQuery {
    #[serde(rename = "maxNodes")]
    max_nodes: Option<usize>,
    #[serde(rename = "maxEdges")]
    max_edges: Option<usize>,
    #[serde(rename = "maxDistance")]
    max_distance: Option<u32>,
    #[serde(rename = "maxEdgesPerNode")]
    max_edges_per_node: Option<usize>,
    builder: Option<String>,
    #[serde(rename = "minRankRatio")]
    min_rank_ratio: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct ProfileDataQuery {
    #[serde(rename = "maxBytes")]
    max_bytes: Option<usize>,
    #[serde(rename = "noPictures")]
    no_pictures: Option<bool>,
}

async fn root_page(State(state): State<AppState>) -> Html<String> {
    let graph = state.graph.read().expect("graph lock poisoned");
    let stats = graph.size();
    let root_npub = graph
        .get_root()
        .parse::<PublicKey>()
        .ok()
        .and_then(|pubkey| pubkey.to_bech32().ok())
        .unwrap_or_else(|| graph.get_root().to_string());
    let profile_count = state
        .profiles
        .read()
        .expect("profile lock poisoned")
        .profile_count();

    let rows = stats
        .size_by_distance
        .iter()
        .map(|(distance, count)| format!("<tr><td>{distance}</td><td>{count}</td></tr>"))
        .collect::<Vec<_>>()
        .join("");

    Html(format!(
        "<!DOCTYPE html>\
         <html>\
           <head>\
             <title>Nostr Social Graph Stats</title>\
             <style>\
               body {{ font-family: sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; }}\
               .stats {{ background: #f5f5f5; padding: 20px; border-radius: 8px; }}\
               .stats h2 {{ margin-top: 0; }}\
               .stats p {{ margin: 10px 0; }}\
               .distance-stats {{ margin-top: 20px; }}\
               .distance-stats h3 {{ margin-bottom: 10px; }}\
               .distance-stats table {{ width: 100%; border-collapse: collapse; }}\
               .distance-stats th, .distance-stats td {{ padding: 8px; text-align: left; border-bottom: 1px solid #ddd; }}\
               .distance-stats th {{ background: #eee; }}\
               .stats a {{ color: #0066cc; text-decoration: none; }}\
               .stats a:hover {{ text-decoration: underline; }}\
               .downloads {{ margin-top: 20px; background: #f5f5f5; padding: 20px; border-radius: 8px; }}\
               .downloads h3 {{ margin-top: 0; }}\
               .downloads ul {{ list-style: none; padding: 0; margin: 0; }}\
               .downloads li {{ margin: 10px 0; }}\
               .downloads a {{ color: #0066cc; text-decoration: none; }}\
               .downloads a:hover {{ text-decoration: underline; }}\
               .profile-stats {{ margin-top: 20px; background: #f5f5f5; padding: 20px; border-radius: 8px; }}\
               .profile-stats h3 {{ margin-top: 0; }}\
               .profile-stats p {{ margin: 10px 0; }}\
             </style>\
           </head>\
           <body>\
             <div class=\"stats\">\
               <h2>Social Graph Statistics</h2>\
               <p>Graph root: <a href=\"https://iris.to/{root_npub}\" target=\"_blank\">{root_npub}</a></p>\
               <p>Total users: {users}</p>\
               <p>Total follows: {follows}</p>\
               <p>Total mutes: {mutes}</p>\
               <div class=\"distance-stats\">\
                 <h3>Users by Follow Distance</h3>\
                 <table>\
                   <thead>\
                     <tr>\
                       <th>Distance</th>\
                       <th>Users</th>\
                     </tr>\
                   </thead>\
                   <tbody>{rows}</tbody>\
                 </table>\
               </div>\
             </div>\
             <div class=\"profile-stats\">\
               <h3>Profile Data Statistics</h3>\
               <p>Total indexed profiles: {profile_count}</p>\
             </div>\
             <div class=\"downloads\">\
               <h3>Download Data</h3>\
               <ul>\
                 <li><a href=\"/social-graph\">Download Social Graph (Binary)</a></li>\
                 <li><a href=\"/social-graph?maxNodes=10000&maxEdges=50000\">Download Social Graph (Binary, Limited)</a></li>\
                 <li><a href=\"/social-graph?maxDistance=2\">Download Social Graph (Binary, Distance ≤ 2)</a></li>\
                 <li><a href=\"/social-graph?maxDistance=2&maxEdges=20000\">Download Social Graph (Binary, Distance ≤ 2, Limited Edges)</a></li>\
                 <li><a href=\"/social-graph?maxEdgesPerNode=100\">Download Social Graph (Binary, ≤100 edges per user)</a></li>\
                 <li><a href=\"/social-graph?maxDistance=2&maxEdgesPerNode=50\">Download Social Graph (Binary, Distance ≤ 2, ≤50 edges per user)</a></li>\
                 <li><a href=\"/profile-data\">Download Profile Data</a></li>\
                 <li><a href=\"/profile-index\">Download Profile Index</a></li>\
               </ul>\
               <p><small>\
                 You can customize the download size using query parameters:<br/>\
                 <code>?maxNodes=N</code> - Limit to N unique users<br/>\
                 <code>?maxEdges=N</code> - Limit to N follow/mute relationships<br/>\
                 <code>?maxDistance=N</code> - Include only users within N follow hops from root<br/>\
                 <code>?maxEdgesPerNode=N</code> - Limit each user to N follow/mute relationships<br/>\
                 Parameters can be combined: <code>?maxDistance=2&maxEdgesPerNode=100</code>\
               </small></p>\
             </div>\
           </body>\
         </html>",
        root_npub = root_npub,
        users = stats.users,
        follows = stats.follows,
        mutes = stats.mutes,
        rows = rows,
        profile_count = profile_count
    ))
}

async fn health(State(state): State<AppState>) -> Response {
    let freshness = state
        .freshness
        .read()
        .expect("freshness lock poisoned")
        .clone();
    let now = unix_timestamp();
    let healthy = freshness.healthy_at(now);
    let (stats, reports) = {
        let graph = state.graph.read().expect("graph lock poisoned");
        (graph.size(), graph.report_count())
    };
    let high_churn_bridges = state
        .churn
        .read()
        .expect("churn lock poisoned")
        .high_churn_pubkeys(now)
        .len();
    let mut response = (
        if healthy {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(serde_json::json!({
            "healthy": healthy,
            "freshness": freshness,
            "users": stats.users,
            "follows": stats.follows,
            "mutes": stats.mutes,
            "reports": reports,
            "high_churn_bridges": high_churn_bridges,
            "graph_builder": state.graph_build_options.mode.as_str(),
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

struct MobileSnapshot {
    generated_at: u64,
    bytes: axum::body::Bytes,
    etag: HeaderValue,
}

/// Mobile bootstrap is intentionally a projection, never a replacement for a
/// client's own graph. Binary revision completeness flags survive projection.
#[derive(Default, Deserialize)]
struct MobileGraphQuery {
    root: Option<String>,
}

fn mobile_snapshot_bytes(
    graph: &SocialGraph,
    root: &str,
    extra_non_propagating: &[String],
) -> std::io::Result<Vec<u8>> {
    let budget = BinaryBudget {
        max_nodes: Some(30_000),
        max_edges: Some(180_000),
        max_distance: Some(4),
        max_edges_per_node: Some(500),
    };
    let bytes = graph
        .to_binary_for_root_with_budget_and_policy(
            root,
            budget,
            4,
            PropagationPolicy::default(),
            extra_non_propagating,
        )
        .map_err(std::io::Error::other)?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err(std::io::Error::other(
            "Mobile graph exceeds its byte budget",
        ));
    }
    Ok(bytes)
}

async fn mobile_graph_binary(
    State(state): State<AppState>,
    Query(query): Query<MobileGraphQuery>,
    headers: HeaderMap,
) -> Response {
    let now = unix_timestamp();
    let default_root = state
        .graph
        .read()
        .expect("graph lock")
        .get_root()
        .to_string();
    let root = query.root.unwrap_or_else(|| default_root.clone());
    // Only maintained public discovery roots: arbitrary roots would permit
    // unbounded traversal/cache work controlled by unauthenticated requests.
    if root != default_root && root != MOBILE_DISCOVERY_ROOT {
        return (StatusCode::BAD_REQUEST, "Unsupported discovery root").into_response();
    }

    let mut cached = state
        .mobile_snapshot
        .lock()
        .expect("snapshot lock poisoned");
    if cached
        .get(&root)
        .is_none_or(|snapshot| now.saturating_sub(snapshot.generated_at) >= 60)
    {
        let churn_bridges = state
            .churn
            .read()
            .expect("churn lock poisoned")
            .high_churn_pubkeys(now);
        let graph = state.graph.read().expect("graph lock poisoned");
        match mobile_snapshot_bytes(&graph, &root, &churn_bridges) {
            Ok(binary) => {
                let etag =
                    HeaderValue::from_str(&format!("\"{}:{}\"", root, sha256::Hash::hash(&binary)))
                        .expect("hash header");
                cached.insert(
                    root.clone(),
                    MobileSnapshot {
                        generated_at: now,
                        bytes: binary.into(),
                        etag,
                    },
                );
            }
            _ => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Mobile graph exceeds its byte budget",
                )
                    .into_response();
            }
        }
    }
    let snapshot = cached.get(&root).expect("snapshot generated");
    let mut response = if headers.get(axum::http::header::IF_NONE_MATCH) == Some(&snapshot.etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        snapshot.bytes.clone().into_response()
    };
    response
        .headers_mut()
        .insert(axum::http::header::ETAG, snapshot.etag.clone());
    response.headers_mut().insert(
        "x-graph-root",
        HeaderValue::from_str(&root).expect("root header"),
    );
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=60, stale-while-revalidate=60"),
    );
    response
}

async fn social_graph_binary(
    State(state): State<AppState>,
    Query(query): Query<SocialGraphQuery>,
) -> Response {
    let graph = state.graph.read().expect("graph lock poisoned");
    let budget = BinaryBudget {
        max_nodes: query.max_nodes,
        max_edges: query.max_edges,
        max_distance: query.max_distance,
        max_edges_per_node: query.max_edges_per_node,
    };

    match graph.to_binary_with_budget_version(budget, 3) {
        Ok(binary) => {
            let mut response = Response::new(binary.into_response().into_body());
            let headers = response.headers_mut();
            headers.insert(
                CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            headers.insert(
                CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"social-graph.bin\""),
            );
            headers.insert(
                CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=60, stale-while-revalidate=60"),
            );
            response
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to build social graph binary: {error}"),
        )
            .into_response(),
    }
}

fn allowlist_text(
    graph: &SocialGraph,
    options: &GraphBuildOptions,
    extra_non_propagating: &[String],
) -> String {
    let mut body = String::new();
    for pubkey in graph
        .build_graph_users(options, extra_non_propagating)
        .users
    {
        body.push_str(&pubkey);
        body.push('\n');
    }
    body
}

async fn allowlist(
    State(state): State<AppState>,
    Query(query): Query<SocialGraphQuery>,
) -> Response {
    let mut options = state.graph_build_options;
    options.max_distance = query.max_distance;
    if let Some(builder) = query.builder.as_deref() {
        match builder.parse::<GraphBuilderMode>() {
            Ok(mode) => options.mode = mode,
            Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
        }
    }
    if let Some(min_rank_ratio) = query.min_rank_ratio {
        if !min_rank_ratio.is_finite() || min_rank_ratio < 0.0 {
            return (
                StatusCode::BAD_REQUEST,
                "minRankRatio must be a non-negative finite number",
            )
                .into_response();
        }
        options.ppr_min_rank_ratio = min_rank_ratio;
    }
    let churn_bridges = state
        .churn
        .read()
        .expect("churn lock poisoned")
        .high_churn_pubkeys(unix_timestamp());
    let graph = state.graph.read().expect("graph lock poisoned");
    let body = allowlist_text(&graph, &options, &churn_bridges);
    let mut response = body.into_response();
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=60, stale-while-revalidate=60"),
    );
    response
}

async fn profile_data(
    State(state): State<AppState>,
    Query(query): Query<ProfileDataQuery>,
) -> Response {
    let rows = state
        .profiles
        .read()
        .expect("profile lock poisoned")
        .snapshot(query.max_bytes, query.no_pictures.unwrap_or(false));

    let mut response = Json(rows).into_response();
    response.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=60, stale-while-revalidate=60"),
    );
    response
}

async fn profile_index(State(state): State<AppState>) -> Response {
    match tokio::fs::read(state.profile_index_path()).await {
        Ok(bytes) => {
            let mut response = Response::new(bytes.into_response().into_body());
            response.headers_mut().insert(
                CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            response.headers_mut().insert(
                CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=60, stale-while-revalidate=60"),
            );
            response
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            (StatusCode::NOT_FOUND, "profile index not found").into_response()
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to read profile index: {error}"),
        )
            .into_response(),
    }
}

#[derive(Debug, Clone)]
struct CanonicalProfile {
    primary_name: Option<String>,
    nip05: Option<String>,
}

fn canonicalize_profile(profile: &serde_json::Map<String, Value>) -> CanonicalProfile {
    let names = extract_profile_names(profile);
    let primary_name = names.first().cloned();
    let nip05 = normalize_nip05(profile.get("nip05"), primary_name.as_deref());

    CanonicalProfile {
        primary_name,
        nip05,
    }
}

fn extract_profile_names(profile: &serde_json::Map<String, Value>) -> Vec<String> {
    let candidates = [
        profile.get("display_name"),
        profile.get("displayName"),
        profile.get("name"),
        profile.get("username"),
    ];
    let mut names = Vec::new();
    let mut seen = BTreeMap::<String, ()>::new();

    for candidate in candidates.into_iter().flatten() {
        let Some(normalized) = normalize_name_value(candidate) else {
            continue;
        };
        let key = normalized.to_lowercase();
        if seen.contains_key(&key) {
            continue;
        }
        seen.insert(key, ());
        names.push(normalized);
    }

    names
}

fn normalize_name_value(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    let trimmed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(PROFILE_NAME_MAX_LENGTH).collect())
}

fn normalize_nip05(value: Option<&Value>, primary_name: Option<&str>) -> Option<String> {
    let value = value?.as_str()?;
    let local_part = value
        .split('@')
        .next()?
        .trim()
        .to_lowercase()
        .chars()
        .take(PROFILE_NAME_MAX_LENGTH)
        .collect::<String>();
    if local_part.is_empty() || local_part.len() == 1 || local_part.starts_with("npub1") {
        return None;
    }
    if primary_name.is_some_and(|name| {
        name.to_lowercase()
            .split_whitespace()
            .collect::<String>()
            .contains(&local_part)
    }) {
        return None;
    }
    Some(local_part)
}

fn profile_picture(profile: &serde_json::Map<String, Value>) -> Option<String> {
    let picture = profile.get("picture")?.as_str()?.trim();
    if picture.is_empty() || picture.len() >= PROFILE_PICTURE_URL_MAX_LENGTH {
        return None;
    }
    Some(picture.trim_start_matches("https://").to_string())
}

// The same sync task services coalesced live membership changes while its
// network requests or interval sleep are pending. No second file writer or
// graph clone is introduced, and the in-flight request is never cancelled.
async fn with_live_allowlist_maintenance<F: std::future::Future>(
    future: F,
    tick: &mut tokio::time::Interval,
    graph: &Arc<RwLock<SocialGraph>>,
    churn: &Arc<RwLock<FollowChurnTracker>>,
    allowlist_options: &GraphBuildOptions,
    forwarder: Option<&Forwarder>,
) -> F::Output {
    tokio::pin!(future);
    loop {
        tokio::select! {
            result = &mut future => return result,
            _ = tick.tick() => {
                if let Some(forwarder) = forwarder {
                    let churn_bridges = churn
                        .read()
                        .expect("churn lock")
                        .high_churn_pubkeys(unix_timestamp());
                    forwarder.refresh_allowlist_if_dirty(
                        &graph.read().expect("graph lock"),
                        allowlist_options,
                        &churn_bridges,
                    );
                }
            }
        }
    }
}

fn forwarding_needs_repair(freshness: &Arc<RwLock<GraphFreshness>>) -> bool {
    freshness
        .read()
        .expect("freshness lock")
        .forwarding_failures
        > 0
}

fn full_reconciliation_due(now: u64, last_full: u64, forwarding_failures: u64) -> bool {
    forwarding_failures > 0 || now.saturating_sub(last_full) >= 86400
}

async fn wait_for_sync_interval_or_repair(
    interval: Duration,
    freshness: &Arc<RwLock<GraphFreshness>>,
) {
    let deadline = tokio::time::Instant::now() + interval;
    while !forwarding_needs_repair(freshness) {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return;
        }
        tokio::time::sleep((deadline - now).min(LIVE_ALLOWLIST_INTERVAL)).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn sync_loop(
    client: NostrClient,
    config: ServerConfig,
    mut checkpoint: GraphCheckpoint,
    graph: Arc<RwLock<SocialGraph>>,
    churn: Arc<RwLock<FollowChurnTracker>>,
    profiles: Arc<RwLock<ProfileStore>>,
    initial_graph_since: Option<u64>,
    freshness: Arc<RwLock<GraphFreshness>>,
    forwarder: Option<Forwarder>,
) -> Result<()> {
    let allowlist_options = config.graph_build_options(None);
    let mut publisher = publisher::SnapshotPublisher::from_env().unwrap_or_else(|error| {
        error!("named snapshot publisher disabled: {error}");
        None
    });
    let mut graph_since = initial_graph_since;
    let mut last_full_reconciliation_at = 0;
    let mut maintenance = tokio::time::interval(LIVE_ALLOWLIST_INTERVAL);
    maintenance.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if forwarding_needs_repair(&freshness) {
            with_live_allowlist_maintenance(
                tokio::time::sleep(FORWARD_REPAIR_BACKOFF),
                &mut maintenance,
                &graph,
                &churn,
                &allowlist_options,
                forwarder.as_ref(),
            )
            .await;
        }
        let cycle_started_at = unix_timestamp();
        let full_reconciliation = full_reconciliation_due(
            cycle_started_at,
            last_full_reconciliation_at,
            freshness
                .read()
                .expect("freshness lock")
                .forwarding_failures,
        );
        let requested_since = if full_reconciliation {
            None
        } else {
            graph_since
        };
        // Retain failure evidence until a complete, durable repair succeeds.
        let forwarding_failures_before = freshness
            .read()
            .expect("freshness lock")
            .forwarding_failures;
        let graph_error = with_live_allowlist_maintenance(
            sync_graph_once(
                &client,
                &config,
                &mut checkpoint,
                &graph,
                &churn,
                requested_since,
                &freshness,
                forwarder.as_ref(),
            ),
            &mut maintenance,
            &graph,
            &churn,
            &allowlist_options,
            forwarder.as_ref(),
        )
        .await
        .err();
        if let Some(error) = &graph_error {
            warn!("graph crawl failed: {error}");
        }
        if let Some(forwarder) = &forwarder {
            with_live_allowlist_maintenance(
                forwarder.drain(),
                &mut maintenance,
                &graph,
                &churn,
                &allowlist_options,
                Some(forwarder),
            )
            .await;
        }
        {
            let churn_bridges = churn
                .read()
                .expect("churn lock poisoned")
                .high_churn_pubkeys(unix_timestamp());
            let crawl_prune_options = config.crawl_build_options(config.crawl_distance);
            let mut graph_guard = graph.write().expect("graph lock poisoned");
            let prune =
                graph_guard.prune_non_admitted_deep_follows(&crawl_prune_options, &churn_bridges);
            if prune.cleared_follow_lists > 0
                || prune.cleared_mute_lists > 0
                || prune.removed_users > 0
            {
                info!(
                    "PPR prune: cleared {} follow lists, {} mute lists, removed {} low-PPR deep users",
                    prune.cleared_follow_lists, prune.cleared_mute_lists, prune.removed_users
                );
                trim_allocator();
            }
            let removed = graph_guard.remove_muted_not_followed_users();
            if removed > 0 {
                info!("removed {removed} muted users without followers");
                trim_allocator();
            }
        }

        // A failed write ends only this cycle. Keep the last committed cursors,
        // in-memory graph and single worker alive for the normal interval retry.
        let capture = graph_error.is_none() && publisher.as_ref().is_some_and(|p| p.due());
        let mut committed_bytes = None;
        let mut completed_at = 0;
        let graph_result: Result<()> = (|| {
            let churn_bridges = {
                let mut churn_guard = churn.write().expect("churn lock poisoned");
                let now = unix_timestamp();
                churn_guard.prune_stale(now);
                let bridges = churn_guard.high_churn_pubkeys(now);
                let churn_path = config.data_dir.join(FOLLOW_CHURN_FILE);
                if (churn_guard.tracked_count() > 0 || churn_path.exists())
                    && let Err(error) = churn_guard.save_atomic(&churn_path)
                {
                    warn!("could not persist follow churn tracker: {error}");
                }
                bridges
            };
            {
                let graph_guard = graph.read().expect("graph lock poisoned");
                if let Some(bytes) =
                    persist_graph_checkpoint(&config, &mut checkpoint, &graph_guard, capture)?
                {
                    match publisher::GraphFiles::capture(
                        &graph_guard,
                        bytes,
                        &allowlist_options,
                        &churn_bridges,
                    ) {
                        Ok(files) => committed_bytes = Some(files),
                        Err(error) => warn!("could not capture named graph export: {error}"),
                    }
                }
                if let Err(error) = save_report_state(&config.data_dir, &graph_guard) {
                    warn!("could not persist report state sidecar: {error}");
                }
                forwarding::refresh_allowlist(&graph_guard, &allowlist_options, &churn_bridges)?;
            }
            if let Some(error) = graph_error {
                return Err(error);
            }
            let now = unix_timestamp();
            let next_since = Some(cycle_started_at.saturating_sub(300));
            let next_full = if full_reconciliation {
                now
            } else {
                last_full_reconciliation_at
            };
            let mut status = freshness.write().expect("freshness lock poisoned");
            let mut committed = status.clone();
            committed.last_graph_success_at = Some(now);
            committed.last_graph_checkpoint_at = Some(now);
            committed.checkpoint_is_partial = false;
            committed.last_full_reconciliation_at = Some(next_full);
            committed.graph_since = next_since;
            committed.consecutive_graph_failures = 0;
            if full_reconciliation && committed.forwarding_failures == forwarding_failures_before {
                committed.forwarding_failures = 0;
                committed.forwarding_last_failure = None;
                if committed.forwarding_enabled {
                    committed.last_forward_reconciliation_at = Some(now);
                }
            }
            write_graph_freshness(&config, &committed)?;
            *status = committed;
            completed_at = now;
            graph_since = next_since;
            last_full_reconciliation_at = next_full;
            Ok(())
        })();
        let graph_committed = graph_result.is_ok();
        if let Err(error) = graph_result {
            committed_bytes = None;
            let mut status = freshness.write().expect("freshness lock poisoned");
            status.consecutive_graph_failures = status.consecutive_graph_failures.saturating_add(1);
            // The HTTP status remains honest even if this small diagnostic write
            // fails on the same filesystem. Neither error stops the sync worker.
            if let Err(status_error) = write_graph_freshness(&config, &status) {
                warn!("could not persist failed graph cycle status: {status_error}");
            }
            warn!("graph cycle remains incomplete; retrying after sync interval: {error}");
        }

        if let (Some(publisher), Some(graph)) = (publisher.as_mut(), committed_bytes) {
            // These files describe one profile view, which may be older than the
            // completed graph. Capturing it never advances the profile cursor.
            let captured: Result<_> = (|| {
                let guard = profiles.read().expect("profile lock poisoned");
                Ok((
                    guard.serialize_rows()?,
                    guard.serialize_index()?,
                    guard.profile_count(),
                ))
            })();
            match captured {
                Ok((rows, index, profiles_count)) => publisher.submit(publisher::Snapshot {
                    root: config.root.clone(),
                    graph,
                    rows,
                    index,
                    profiles_count,
                    graph_completed_at: completed_at,
                    graph_since: graph_since.expect("committed graph cursor"),
                    generated_at: unix_timestamp(),
                }),
                Err(error) => {
                    warn!("could not capture profile files for graph publication: {error}")
                }
            }
        }
        info!(
            "sync cycle finished: graph_committed={graph_committed} users={}",
            graph.read().expect("graph lock poisoned").size().users
        );

        with_live_allowlist_maintenance(
            wait_for_sync_interval_or_repair(config.sync_interval, &freshness),
            &mut maintenance,
            &graph,
            &churn,
            &allowlist_options,
            forwarder.as_ref(),
        )
        .await;
    }
}

async fn sync_profile_loop(
    client: NostrClient,
    config: ServerConfig,
    graph: Arc<RwLock<SocialGraph>>,
    churn: Arc<RwLock<FollowChurnTracker>>,
    profiles: Arc<RwLock<ProfileStore>>,
    freshness: Arc<RwLock<GraphFreshness>>,
) {
    // A file timestamp cannot certify a finished relay sweep. Reconcile fully
    // after restart, including profiles saved during a previously failed sweep.
    let mut since = None;
    let mut covered_authors = HashSet::new();
    loop {
        if forwarding_needs_repair(&freshness) {
            tokio::time::sleep(FORWARD_REPAIR_BACKOFF).await;
        }
        let started_at = unix_timestamp();
        let fetched = sync_profiles_once(
            &client,
            &config,
            &graph,
            &churn,
            &profiles,
            since,
            &covered_authors,
            &freshness,
        )
        .await;
        // Preserve received rows even when a later batch fails. Only a complete
        // sweep followed by both durable files can advance the in-memory cursor.
        let saved: Result<()> = (|| {
            let guard = profiles.read().expect("profile lock poisoned");
            guard.save_profile_rows()?;
            guard.save_profile_index(&config.profile_index_path)?;
            Ok(())
        })();
        let committed = fetched.and_then(|authors| saved.map(|()| authors));
        let profiles_committed = committed.is_ok();
        match committed {
            Ok(authors) => {
                since = Some(started_at.saturating_sub(300));
                covered_authors = authors;
            }
            Err(error) => {
                warn!("profile cycle remains incomplete; retrying after sync interval: {error}")
            }
        }
        info!(
            "profile cycle finished: profiles_committed={profiles_committed} profiles={}",
            profiles
                .read()
                .expect("profile lock poisoned")
                .profile_count()
        );
        wait_for_sync_interval_or_repair(config.sync_interval, &freshness).await;
    }
}

async fn connect_client(config: &ServerConfig) -> Result<NostrClient> {
    let client = NostrClient::new(Keys::generate());
    for relay in &config.relay_urls {
        client
            .add_relay(relay)
            .await
            .map_err(|error| ServerError::Io(std::io::Error::other(error.to_string())))?;
    }
    client.connect().await;
    client.wait_for_connection(Duration::from_secs(5)).await;
    Ok(client)
}

async fn subscribe_live_notifications(client: &NostrClient) -> Result<()> {
    let since = Timestamp::from(unix_timestamp());
    client
        .subscribe(
            Filter::new()
                .kinds(vec![
                    Kind::from(3_u16),
                    Kind::from(10_000_u16),
                    Kind::from(1_984_u16),
                ])
                .since(since),
            None,
        )
        .await
        .map_err(|error| ServerError::Io(std::io::Error::other(error.to_string())))?;
    client
        .subscribe(
            Filter::new()
                .kind(Kind::from(5_u16))
                .custom_tag(SingleLetterTag::lowercase(Alphabet::K), "1984")
                .since(since),
            None,
        )
        .await
        .map_err(|error| ServerError::Io(std::io::Error::other(error.to_string())))?;
    client
        .subscribe(Filter::new().kind(Kind::from(0_u16)).since(since), None)
        .await
        .map_err(|error| ServerError::Io(std::io::Error::other(error.to_string())))?;
    Ok(())
}

async fn notification_loop(
    client: NostrClient,
    config: ServerConfig,
    graph: Arc<RwLock<SocialGraph>>,
    churn: Arc<RwLock<FollowChurnTracker>>,
    profiles: Arc<RwLock<ProfileStore>>,
    freshness: Arc<RwLock<GraphFreshness>>,
    forwarder: Option<Forwarder>,
) -> Result<()> {
    let mut notifications = client.notifications();

    loop {
        match notifications.recv().await {
            Ok(RelayPoolNotification::Event {
                subscription_id,
                event,
                ..
            }) => {
                // The bounded batch collectors own crawl events. Processing them
                // here too doubles forwarding and can overflow the live queue.
                let sub = subscription_id.as_str();
                if sub.starts_with("graph-crawl-") || sub.starts_with("report-crawl-") {
                    continue;
                }
                if matches!(event.kind.as_u16(), 3 | 10_000 | 1_984 | 5) {
                    freshness
                        .write()
                        .expect("freshness lock poisoned")
                        .last_live_event_at = Some(unix_timestamp());
                }
                let allowlist_affected =
                    handle_live_event(&config, &graph, &churn, &profiles, &event);
                if let Some(forwarder) = &forwarder {
                    let kind = event.kind.as_u16();
                    if matches!(kind, 3 | 10_000) {
                        let winner = graph
                            .read()
                            .expect("graph lock")
                            .get_list_revision(&event.pubkey.to_hex(), kind as u32)
                            .is_some_and(|revision| revision.id == event.id.to_hex());
                        if winner {
                            // A winning follow or mute list may introduce graph IDs.
                            // Coalesce these hints instead of scanning/writing per event.
                            forwarder.mark_allowlist_dirty();
                            forwarder.try_enqueue(&event);
                        }
                    } else if allowlist_affected {
                        forwarder.mark_allowlist_dirty();
                    }
                }
            }
            Ok(RelayPoolNotification::Shutdown) => {
                warn!("relay notification channel shutdown");
                return Ok(());
            }
            Ok(RelayPoolNotification::Message { .. }) => {}
            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                warn!("notification loop lagged and skipped {skipped} events");
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                warn!("notification loop closed");
                return Ok(());
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn sync_graph_once(
    client: &NostrClient,
    config: &ServerConfig,
    checkpoint: &mut GraphCheckpoint,
    graph: &Arc<RwLock<SocialGraph>>,
    churn: &Arc<RwLock<FollowChurnTracker>>,
    since: Option<u64>,
    freshness: &Arc<RwLock<GraphFreshness>>,
    forwarder: Option<&Forwarder>,
) -> Result<()> {
    let mut current_distance = 0u32;
    let allowlist_options = config.graph_build_options(None);
    let crawl_options = config.crawl_build_options(None);

    loop {
        if config
            .crawl_distance
            .is_some_and(|max_distance| current_distance > max_distance)
        {
            break;
        }

        let churn_bridges = churn
            .read()
            .expect("churn lock")
            .high_churn_pubkeys(unix_timestamp());
        let authors = {
            let guard = graph.read().expect("graph lock poisoned");
            forwarding::refresh_allowlist(&guard, &allowlist_options, &churn_bridges)?;
            guard.crawl_frontier_at_distance(current_distance, &crawl_options, &churn_bridges)
        };

        if authors.is_empty() {
            let max_known_distance = graph
                .read()
                .expect("graph lock poisoned")
                .size()
                .size_by_distance
                .keys()
                .copied()
                .max()
                .unwrap_or(0);
            if current_distance >= max_known_distance {
                break;
            }
            current_distance = current_distance.saturating_add(1);
            continue;
        }
        info!(
            "crawling {} authors at distance {} via {} builder",
            authors.len(),
            current_distance,
            config.crawl_builder
        );

        graph_crawl::fetch_distance(
            client,
            &authors,
            config.crawl_batch_size.clamp(1, MAX_GRAPH_CRAWL_AUTHORS),
            since,
            graph,
            churn,
            freshness,
            forwarder,
        )
        .await?;

        {
            let guard = graph.read().expect("graph lock");
            persist_graph_checkpoint(config, checkpoint, &guard, false)?;
        }
        {
            let mut status = freshness.write().expect("freshness lock");
            let mut committed = status.clone();
            committed.last_graph_checkpoint_at = Some(unix_timestamp());
            committed.checkpoint_distance = Some(current_distance);
            committed.checkpoint_is_partial = true;
            write_graph_freshness(config, &committed)?;
            *status = committed;
        }
        info!(
            "persisted PARTIAL graph crawl through distance {current_distance}; full repair is not complete"
        );
        current_distance = current_distance.saturating_add(1);
    }

    if let Err(error) = sync_reports_once(client, config, graph, since).await {
        warn!("report crawl incomplete (non-fatal): {error}");
    }

    Ok(())
}

async fn sync_reports_once(
    client: &NostrClient,
    config: &ServerConfig,
    graph: &Arc<RwLock<SocialGraph>>,
    since: Option<u64>,
) -> Result<()> {
    let Some(report_distance) = config.report_crawl_distance else {
        return Ok(());
    };
    let effective_distance = match config.crawl_distance {
        Some(crawl_distance) => report_distance.min(crawl_distance),
        None => report_distance,
    };
    let authors = graph
        .read()
        .expect("graph lock poisoned")
        .users_in_distance_order(Some(effective_distance));
    if authors.is_empty() {
        return Ok(());
    }

    let mut applied_reports = 0usize;
    let pubkeys = parse_public_keys(&authors);
    for chunk in pubkeys.chunks(MAX_REPORT_CRAWL_AUTHORS) {
        let mut filter = Filter::new()
            .authors(chunk.to_vec())
            .kind(Kind::from(1_984_u16));
        if let Some(since) = since {
            filter = filter.since(Timestamp::from(since));
        }
        let events = fetch_regular_batch(client, filter, "report").await?;
        if events.is_empty() {
            continue;
        }
        let mut guard = graph.write().expect("graph lock poisoned");
        for event in events {
            if let Some(parsed) = sdk_event_to_social_graph_event(&event) {
                guard.handle_event(&parsed, false, 1.0);
                applied_reports += 1;
            }
        }
    }

    // Fetch NIP-09 kind 5 deletions for authors who have active stored reports,
    // catching clients that omit the optional `["k", "1984"]` tag.
    let reporters = graph.read().expect("graph lock poisoned").get_reporters();
    let reporter_keys = parse_public_keys(&reporters);
    let mut applied_deletions = 0usize;
    for chunk in reporter_keys.chunks(MAX_REPORT_CRAWL_AUTHORS) {
        let mut filter = Filter::new()
            .authors(chunk.to_vec())
            .kind(Kind::from(5_u16));
        if let Some(since) = since {
            filter = filter.since(Timestamp::from(since));
        }
        let events = fetch_regular_batch(client, filter, "report").await?;
        if events.is_empty() {
            continue;
        }
        let mut guard = graph.write().expect("graph lock poisoned");
        for event in events {
            if let Some(parsed) = sdk_event_to_social_graph_event(&event) {
                guard.handle_event(&parsed, false, 1.0);
                applied_deletions += 1;
            }
        }
    }

    if applied_reports > 0 || applied_deletions > 0 {
        info!(
            "processed {applied_reports} report events and {applied_deletions} deletion events through distance {effective_distance}"
        );
    }
    Ok(())
}

// The SDK convenience fetch returns Ok(empty) even if every relay is offline.
// A crawl watermark requires an actual EOSE, not merely a completed timeout.
async fn fetch_graph_batch(client: &NostrClient, filter: Filter) -> Result<Vec<nostr_sdk::Event>> {
    fetch_crawl_batch(client, filter, "graph", false, true).await
}

async fn fetch_regular_batch(
    client: &NostrClient,
    filter: Filter,
    kind: &str,
) -> Result<Vec<nostr_sdk::Event>> {
    fetch_crawl_batch(client, filter, kind, false, false).await
}

async fn fetch_crawl_batch(
    client: &NostrClient,
    filter: Filter,
    kind: &str,
    require_all_eose: bool,
    replaceable: bool,
) -> Result<Vec<nostr_sdk::Event>> {
    use nostr_sdk::{RelayMessage, SubscriptionId};
    let id = SubscriptionId::new(format!("{kind}-crawl-{}", SubscriptionId::generate()));
    let mut notifications = client.notifications();
    let subscribed = match client
        .subscribe_with_id(id.clone(), filter.clone(), None)
        .await
    {
        Ok(subscribed) => subscribed,
        Err(error) => {
            // The SDK saves the subscription before checking its relay targets.
            client.unsubscribe(&id).await;
            return Err(ServerError::Io(std::io::Error::other(error.to_string())));
        }
    };
    if subscribed.success.is_empty() || (require_all_eose && !subscribed.failed.is_empty()) {
        client.unsubscribe(&id).await;
        return Err(ServerError::Io(std::io::Error::other(format!(
            "Incomplete {kind} crawl subscription"
        ))));
    }
    let mut pending = subscribed.success;
    let mut completed = false;
    let mut winners = BTreeMap::<(String, u16), nostr_sdk::Event>::new();
    let mut regular = BTreeMap::<String, nostr_sdk::Event>::new();
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match notifications.recv().await {
                Ok(RelayPoolNotification::Message { relay_url, message }) => match message {
                    RelayMessage::Event {
                        subscription_id,
                        event,
                    } if subscription_id.as_ref() == &id => {
                        if filter.match_event(&event, Default::default()) && event.verify().is_ok()
                        {
                            if replaceable {
                                let key = (event.pubkey.to_hex(), event.kind.as_u16());
                                let replace = winners.get(&key).is_none_or(|old| {
                                    event.created_at > old.created_at
                                        || (event.created_at == old.created_at && event.id < old.id)
                                });
                                if replace {
                                    winners.insert(key, event.into_owned());
                                }
                            } else {
                                regular
                                    .entry(event.id.to_hex())
                                    .or_insert_with(|| event.into_owned());
                            }
                        }
                    }
                    RelayMessage::EndOfStoredEvents(subscription_id)
                        if subscription_id.as_ref() == &id =>
                    {
                        completed = true;
                        pending.remove(&relay_url);
                        if pending.is_empty() {
                            return Ok(());
                        }
                    }
                    _ => {}
                },
                Ok(RelayPoolNotification::Shutdown) => return Err("Crawl relay pool shut down"),
                Err(_) => return Err("Crawl notification stream lost messages"),
                _ => {}
            }
        }
    })
    .await;
    client.unsubscribe(&id).await;
    if let Ok(Err(error)) = result {
        return Err(ServerError::Io(std::io::Error::other(error)));
    }
    if !completed || (require_all_eose && !pending.is_empty()) {
        return Err(ServerError::Io(std::io::Error::other(format!(
            "{kind} crawl timed out without completed EOSE"
        ))));
    }
    Ok(if replaceable {
        winners.into_values().collect()
    } else {
        regular.into_values().collect()
    })
}

async fn fetch_graph_events(
    client: &NostrClient,
    authors: &[String],
    since: Option<u64>,
    graph: &Arc<RwLock<SocialGraph>>,
    churn: &Arc<RwLock<FollowChurnTracker>>,
    forwarder: Option<&Forwarder>,
) -> Result<()> {
    let pubkeys = parse_public_keys(authors);
    if pubkeys.is_empty() {
        return Ok(());
    }

    let mut events = Vec::new();
    for chunk in pubkeys.chunks(MAX_GRAPH_CRAWL_AUTHORS) {
        events.extend(fetch_graph_batch(client, graph_filter(chunk.to_vec(), since)).await?);
    }

    apply_graph_events(events, authors.len(), graph, churn, forwarder).await;
    Ok(())
}

async fn apply_graph_events(
    events: Vec<nostr_sdk::Event>,
    author_count: usize,
    graph: &Arc<RwLock<SocialGraph>>,
    churn: &Arc<RwLock<FollowChurnTracker>>,
    forwarder: Option<&Forwarder>,
) {
    let mut forward = Vec::new();
    let mut applied = 0usize;
    let mut churn_updates = Vec::new();
    {
        let mut guard = graph.write().expect("graph lock poisoned");
        for event in events.into_iter() {
            if let Some(parsed) = sdk_event_to_social_graph_event(&event) {
                if let Some(update) = guard.handle_event_with_diff(&parsed, true, 1.0)
                    && update.replaced_existing
                    && (update.added > 0 || update.removed > 0)
                {
                    churn_updates.push((parsed.pubkey.clone(), parsed.created_at, update));
                }
                applied += 1;
                if guard
                    .get_list_revision(&parsed.pubkey, parsed.kind)
                    .is_some_and(|revision| revision.id == parsed.id)
                {
                    forward.push(event);
                }
            }
        }
    }
    if !churn_updates.is_empty() {
        let mut churn_guard = churn.write().expect("churn lock poisoned");
        for (pubkey, created_at, update) in churn_updates {
            churn_guard.record_update(&pubkey, created_at, update);
        }
    }
    if let Some(forwarder) = forwarder {
        for event in forward {
            forwarder.enqueue(&event).await;
        }
    }
    if applied > 0 {
        info!("applied {applied} graph events for {author_count} authors");
    }
}

fn handle_live_event(
    config: &ServerConfig,
    graph: &Arc<RwLock<SocialGraph>>,
    churn: &Arc<RwLock<FollowChurnTracker>>,
    profiles: &Arc<RwLock<ProfileStore>>,
    event: &nostr_sdk::Event,
) -> bool {
    let Some(event) = sdk_event_to_social_graph_event(event) else {
        return false;
    };

    match event.kind {
        3 => {
            let update = graph
                .write()
                .expect("graph lock poisoned")
                .handle_event_with_diff(&event, false, 1.0);
            if let Some(update) = update
                && update.replaced_existing
                && (update.added > 0 || update.removed > 0)
            {
                churn.write().expect("churn lock poisoned").record_update(
                    &event.pubkey,
                    event.created_at,
                    update,
                );
                return true;
            }
            false
        }
        10_000 | 1_984 | 5 => {
            let mut guard = graph.write().expect("graph lock poisoned");
            let before_reports = guard.report_count();
            guard.handle_event(&event, false, 1.0);
            event.kind == 10_000 || guard.report_count() != before_reports
        }
        0 => {
            let distance = graph
                .read()
                .expect("graph lock poisoned")
                .get_follow_distance(&event.pubkey);
            if distance < 1000
                && config
                    .profile_distance
                    .is_none_or(|max_distance| distance <= max_distance)
            {
                profiles
                    .write()
                    .expect("profile lock poisoned")
                    .apply_event(&event);
            }
            false
        }
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
async fn sync_profiles_once(
    client: &NostrClient,
    config: &ServerConfig,
    graph: &Arc<RwLock<SocialGraph>>,
    churn: &Arc<RwLock<FollowChurnTracker>>,
    profiles: &Arc<RwLock<ProfileStore>>,
    since: Option<u64>,
    covered_authors: &HashSet<String>,
    freshness: &Arc<RwLock<GraphFreshness>>,
) -> Result<HashSet<String>> {
    if forwarding_needs_repair(freshness) {
        return Err(std::io::Error::other("profile crawl deferred for forwarding repair").into());
    }
    let churn_bridges = churn
        .read()
        .expect("churn lock poisoned")
        .high_churn_pubkeys(unix_timestamp());
    let profile_options = config.crawl_build_options(config.profile_distance);
    let mut authors = graph
        .read()
        .expect("graph lock poisoned")
        .build_graph_users(&profile_options, &churn_bridges)
        .users;
    if let Some(limit) = config.profile_limit {
        authors.truncate(limit);
    }

    for author_chunk in authors.chunks(config.profile_batch_size.max(1)) {
        // Stop only after fetch cleanup has closed its subscription.
        if forwarding_needs_repair(freshness) {
            return Err(
                std::io::Error::other("profile crawl deferred for forwarding repair").into(),
            );
        }
        // A saved row is not proof that this author was covered by the last
        // successful sweep. Newly reachable authors need their full history.
        let (new_authors, known_authors) = {
            let guard = profiles.read().expect("profile lock poisoned");
            author_chunk
                .iter()
                .cloned()
                .partition::<Vec<_>, _>(|author| {
                    !guard.rows_by_pubkey.contains_key(author.as_str())
                        || !covered_authors.contains(author)
                })
        };

        if !new_authors.is_empty() {
            fetch_profile_events(client, &new_authors, None, profiles).await?;
        }
        if forwarding_needs_repair(freshness) {
            return Err(
                std::io::Error::other("profile crawl deferred for forwarding repair").into(),
            );
        }
        if !known_authors.is_empty() {
            fetch_profile_events(client, &known_authors, since, profiles).await?;
        }
    }

    Ok(authors.into_iter().collect())
}

async fn fetch_profile_events(
    client: &NostrClient,
    authors: &[String],
    since: Option<u64>,
    profiles: &Arc<RwLock<ProfileStore>>,
) -> Result<()> {
    let pubkeys = parse_public_keys(authors);
    if pubkeys.is_empty() {
        return Ok(());
    }

    let filter = profile_filter(pubkeys, since);
    let events = fetch_crawl_batch(client, filter, "profile", true, true).await?;

    let mut guard = profiles.write().expect("profile lock poisoned");
    let mut applied = 0usize;
    for event in events.into_iter() {
        if let Some(event) = sdk_event_to_social_graph_event(&event)
            && guard.apply_event(&event)
        {
            applied += 1;
        }
    }
    if applied > 0 {
        info!(
            "applied {applied} profile events for {} authors",
            authors.len()
        );
    }
    Ok(())
}

fn parse_public_keys(authors: &[String]) -> Vec<PublicKey> {
    authors
        .iter()
        .filter_map(|author| author.parse::<PublicKey>().ok())
        .collect()
}

fn graph_filter(pubkeys: Vec<PublicKey>, since: Option<u64>) -> Filter {
    let limit = pubkeys.len() * 2;
    let filter = Filter::new()
        .authors(pubkeys)
        .kinds(vec![Kind::from(3_u16), Kind::from(10_000_u16)])
        .limit(limit);
    if let Some(since) = since {
        filter.since(Timestamp::from(since))
    } else {
        filter
    }
}

fn profile_filter(pubkeys: Vec<PublicKey>, since: Option<u64>) -> Filter {
    let filter = Filter::new().authors(pubkeys).kind(Kind::from(0_u16));
    if let Some(since) = since {
        filter.since(Timestamp::from(since))
    } else {
        filter
    }
}

fn sdk_event_to_social_graph_event<T: serde::Serialize>(event: &T) -> Option<NostrEvent> {
    let value = serde_json::to_value(event).ok()?;
    let tags = value
        .get("tags")?
        .as_array()?
        .iter()
        .map(|tag| {
            tag.as_array()?
                .iter()
                .map(|part| part.as_str().map(ToOwned::to_owned))
                .collect::<Option<Vec<_>>>()
        })
        .collect::<Option<Vec<_>>>()?;

    Some(NostrEvent {
        created_at: value.get("created_at")?.as_u64()?,
        content: value.get("content")?.as_str()?.to_string(),
        tags,
        kind: value.get("kind")?.as_u64()? as u32,
        pubkey: value.get("pubkey")?.as_str()?.to_string(),
        id: value.get("id")?.as_str()?.to_string(),
        sig: value.get("sig")?.as_str()?.to_string(),
    })
}

fn parse_relay_urls(raw: Option<String>) -> Vec<String> {
    raw.map(|value| {
        value
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .collect::<Vec<_>>()
    })
    .filter(|urls| !urls.is_empty())
    .unwrap_or_else(|| {
        DEFAULT_RELAY_URLS
            .iter()
            .map(|url| (*url).to_string())
            .collect()
    })
}

fn parse_env_u16(name: &str, default: u16) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(default)
}

fn parse_env_usize(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

fn parse_env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

fn parse_optional_usize(raw: Option<String>) -> Option<usize> {
    raw.and_then(|value| value.parse::<usize>().ok())
        .filter(|value| *value > 0)
}

fn parse_optional_distance(raw: Option<String>, default: Option<u32>) -> Option<u32> {
    match raw.as_deref().map(str::trim) {
        Some("") => default,
        Some("all") => None,
        Some(value) => value.parse::<u32>().ok().or(default),
        None => default,
    }
}

fn path_has_entries(path: &Path) -> bool {
    fs::read_dir(path)
        .ok()
        .and_then(|mut entries| entries.next())
        .is_some()
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn explicit_loopback_binding_does_not_open_all_interfaces() {
        let address = parse_listen_address(Some("127.0.0.1"), 0).unwrap();
        let listener = tokio::net::TcpListener::bind(address).await.unwrap();
        assert!(listener.local_addr().unwrap().ip().is_loopback());
        assert!(
            parse_listen_address(Some("::1"), 3000)
                .unwrap()
                .ip()
                .is_loopback()
        );
        assert!(
            parse_listen_address(None, 3000)
                .unwrap()
                .ip()
                .is_unspecified()
        );
        assert!(parse_listen_address(Some("localhost"), 3000).is_err());
        assert!(parse_listen_address(Some(""), 3000).is_err());
    }

    #[tokio::test]
    async fn server_rejects_missing_crawl_relays_before_opening_data() {
        let mut config = ServerConfig::from_env();
        config.relay_urls.clear();
        let error = run(config).await.unwrap_err();
        assert!(error.to_string().contains("RELAY_URLS must contain"));
    }

    #[test]
    fn relay_urls_are_empty_until_explicitly_configured() {
        assert!(DEFAULT_RELAY_URLS.is_empty());
        assert!(parse_relay_urls(None).is_empty());
        assert!(parse_relay_urls(Some(" , ".to_string())).is_empty());
    }

    #[test]
    fn relay_urls_parse_explicit_configuration() {
        assert_eq!(
            parse_relay_urls(Some(
                "wss://relay-a.example, wss://relay-b.example ".to_string()
            )),
            vec![
                "wss://relay-a.example".to_string(),
                "wss://relay-b.example".to_string()
            ]
        );
    }

    #[test]
    fn crawl_defaults_to_ppr_without_distance_cap() {
        assert_eq!(
            parse_graph_builder_mode(None, GraphBuilderMode::Ppr),
            GraphBuilderMode::Ppr
        );
        assert_eq!(parse_optional_distance(None, None), None);
        assert_eq!(parse_optional_distance(Some("6".to_string()), None), Some(6));
        assert_eq!(
            parse_optional_distance(Some("all".to_string()), Some(4)),
            None
        );

        let mut config = ServerConfig::from_env();
        config.graph_builder = GraphBuilderMode::Ppr;
        config.crawl_builder = GraphBuilderMode::Ppr;
        config.crawl_distance = None;
        config.ppr_min_rank_ratio = DEFAULT_PPR_MIN_RANK_RATIO;

        let allowlist = config.graph_build_options(None);
        let crawl = config.crawl_build_options(config.crawl_distance);
        assert_eq!(allowlist.mode, GraphBuilderMode::Ppr);
        assert_eq!(crawl.mode, GraphBuilderMode::Ppr);
        assert_eq!(crawl.max_distance, None);
        assert_eq!(allowlist.ppr_min_rank_ratio, 1e-9);
        assert_eq!(crawl.ppr_min_rank_ratio, 1e-9);
    }
}

#[cfg(test)]
mod graph_crawl_tests {
    use super::*;

    #[test]
    fn missed_forwarding_forces_full_repair_without_a_daily_wait() {
        assert!(!full_reconciliation_due(1001, 1000, 0));
        assert!(full_reconciliation_due(1001, 1000, 1));
        assert!(full_reconciliation_due(87400, 1000, 0));
        assert_eq!(FORWARD_REPAIR_BACKOFF, Duration::from_secs(30));
    }

    #[test]
    fn graph_filters_bound_both_kinds_below_default_relay_caps() {
        let authors: Vec<_> = (0..128).map(|_| Keys::generate().public_key()).collect();
        let filters: Vec<_> = authors
            .chunks(MAX_GRAPH_CRAWL_AUTHORS)
            .map(|chunk| graph_filter(chunk.to_vec(), Some(123)))
            .collect();
        assert_eq!(filters.len(), 4);
        for (filter, authors) in filters.iter().zip(authors.chunks(32)) {
            let value = serde_json::to_value(filter).unwrap();
            assert_eq!(value["limit"], 64);
            assert_eq!(value["since"], 123);
            assert_eq!(value["kinds"], serde_json::json!([3, 10_000]));
            assert_eq!(value["authors"].as_array().unwrap().len(), authors.len());
        }
        let single = serde_json::to_value(graph_filter(vec![authors[0]], None)).unwrap();
        assert_eq!(single["limit"], 2);
        assert!(single.get("since").is_none());
    }

    #[tokio::test]
    async fn disconnected_relays_cannot_mark_an_empty_crawl_successful() {
        let client = NostrClient::new(Keys::generate());
        let filter = graph_filter(
            vec![PublicKey::from_hex(DEFAULT_SOCIAL_GRAPH_ROOT).unwrap()],
            None,
        );
        assert!(fetch_graph_batch(&client, filter).await.is_err());
        let filter = profile_filter(
            vec![PublicKey::from_hex(DEFAULT_SOCIAL_GRAPH_ROOT).unwrap()],
            None,
        );
        assert!(
            fetch_crawl_batch(&client, filter, "profile", true, true)
                .await
                .is_err()
        );
    }

    #[test]
    fn profile_files_keep_exact_row_and_fuse_bytes() {
        const PREFIX: &str = concat!(
            r#"{"keys":[{"path":["name"],"id":"name","weight":1,"src":"name"},"#,
            r#"{"path":["pubKey"],"id":"pubKey","weight":1,"src":"pubKey"},"#,
            r#"{"path":["nip05"],"id":"nip05","weight":1,"src":"nip05"}],"records":["#,
        );
        let rows = r#"[["key-b","  Two  Words  ","","ignored picture"],["key-a","  "," β "],["key\"c","Solo","a b c"],["key-d"]]"#;
        let expected = concat!(
            r#"{"i":0,"$":{"0":{"v":"Two  Words","n":0.707},"1":{"v":"key-b","n":1}}},"#,
            r#"{"i":1,"$":{"1":{"v":"key-a","n":1},"2":{"v":"β","n":1}}},"#,
            r#"{"i":2,"$":{"0":{"v":"Solo","n":1},"1":{"v":"key\"c","n":1},"2":{"v":"a b c","n":0.577}}},"#,
            r#"{"i":3,"$":{"1":{"v":"key-d","n":1}}}"#,
        );
        for (rows, records) in [("[]", ""), (rows, expected)] {
            let store =
                ProfileStore::from_snapshot_bytes("profiles.json", rows.as_bytes()).unwrap();
            assert_eq!(store.serialize_rows().unwrap(), rows.as_bytes());
            assert_eq!(
                store.serialize_index().unwrap(),
                format!("{PREFIX}{records}]}}").as_bytes()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn atomic_profile_save_preserves_permissions_and_last_good_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.json");
        fs::write(&path, b"old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        write_profile_atomic(&path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );

        let obstruction = dir.path().join("index.json");
        fs::create_dir(&obstruction).unwrap();
        assert!(write_profile_atomic(&obstruction, b"bad").is_err());
        assert!(obstruction.is_dir());
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
