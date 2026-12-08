//! Optional personalized PageRank over an immutable, bounded graph snapshot.
//!
//! Ranking never changes the graph, fetches data, or runs during ingestion.
//! Cache snapshots/results by root and application graph revision. Scores reflect
//! the supplied graph's coverage; they do not replace application trust policies.
//!
//! ```
//! use nostr_social_graph::{SocialGraph, ranking::{
//!     create_ranking_snapshot, calculate_page_rank, PageRankOptions, RankingLimits,
//! }};
//! let mut graph = SocialGraph::new("reader");
//! graph.add_positive_relation("reader", "publisher", 1)?;
//! let snapshot = create_ranking_snapshot(&graph, RankingLimits::default())?;
//! let result = calculate_page_rank(&snapshot, PageRankOptions::default())?;
//! assert!(result.stats.converged);
//! assert!(result.get("publisher") > 0.0);
//! # Ok::<(), Box<dyn std::error::Error>>(())
//! ```

use std::borrow::Cow;

use indexmap::{IndexMap, IndexSet};

use crate::storage::{EdgeSet, IdSet};
use crate::{PropagationPolicy, SocialGraph, dense_hint_for};

#[derive(Debug, Clone, Copy)]
pub struct RankingLimits {
    pub max_nodes: usize,
    /// Inspected follows and mutes, including excluded edges.
    pub max_edges: usize,
}

impl Default for RankingLimits {
    fn default() -> Self {
        Self {
            max_nodes: 250_000,
            max_edges: 2_000_000,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct PageRankOptions {
    /// Probability of following an edge. Remaining mass restarts at the root.
    pub damping: f64,
    /// Stop when the L1 difference between successive vectors is at most this.
    pub tolerance: f64,
    pub max_iterations: usize,
    /// Worst-case node + follow-edge visits across iterations.
    pub max_work: usize,
}

impl Default for PageRankOptions {
    fn default() -> Self {
        Self {
            damping: 0.5,
            tolerance: 1e-8,
            max_iterations: 64,
            max_work: 64_000_000,
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum RankingError {
    #[error("invalid ranking parameter: {0}")]
    InvalidParameter(&'static str),
    #[error("ranking limit exceeded: {0}")]
    LimitExceeded(&'static str),
    #[error("ranking graph contains an unknown node id")]
    InvalidGraph,
}

type Result<T> = std::result::Result<T, RankingError>;

/// Reachable positive edges in compressed sparse row order, with root at index 0.
/// Owns its keys/edges and survives edits to the original graph. Mutes are applied
/// while preparing the snapshot; PageRank needs no retained negative-edge array.
#[derive(Debug, Clone)]
pub struct RankingSnapshot {
    keys: IndexSet<String>,
    offsets: Vec<u32>,
    targets: Vec<u32>,
}

impl RankingSnapshot {
    pub fn root(&self) -> &str {
        &self.keys[0]
    }
    pub fn keys(&self) -> impl ExactSizeIterator<Item = &str> {
        self.keys.iter().map(String::as_str)
    }
    pub fn node_count(&self) -> usize {
        self.keys.len()
    }
    pub fn edge_count(&self) -> usize {
        self.targets.len()
    }
    /// Numeric buffer payload, excluding keys, hash tables and allocator overhead.
    pub fn array_bytes(&self) -> usize {
        (self.offsets.len() + self.targets.len()) * size_of::<u32>()
    }
    /// Read-only adjacency, using indices in `keys()` order.
    #[inline]
    pub fn outgoing(&self, index: usize) -> Option<&[u32]> {
        let start = *self.offsets.get(index)? as usize;
        let end = *self.offsets.get(index + 1)? as usize;
        Some(&self.targets[start..end])
    }
}

/// Root mutes (and active root reports not negated by a root follow) exclude
/// the target and its outgoing influence. Other authors' mutes override their
/// own follow edges. Self-links are ignored, and disconnected components
/// receive no influence. Limits reject instead of silently truncating.
pub fn create_ranking_snapshot(
    graph: &SocialGraph,
    limits: RankingLimits,
) -> Result<RankingSnapshot> {
    create_ranking_snapshot_internal(graph, limits, None, &[])
}

/// Like `create_ranking_snapshot`, but also excludes overmuted nodes and stops
/// outgoing influence from bad-neighborhood bridges and `extra_non_propagating`
/// accounts (e.g. high-churn `kind 3` bots).
pub fn create_ranking_snapshot_with_policy(
    graph: &SocialGraph,
    limits: RankingLimits,
    policy: PropagationPolicy,
    extra_non_propagating: &[String],
) -> Result<RankingSnapshot> {
    create_ranking_snapshot_internal(graph, limits, Some(policy), extra_non_propagating)
}

fn create_ranking_snapshot_internal(
    graph: &SocialGraph,
    limits: RankingLimits,
    policy: Option<PropagationPolicy>,
    extra_non_propagating: &[String],
) -> Result<RankingSnapshot> {
    for (name, value) in [
        ("max_nodes", limits.max_nodes),
        ("max_edges", limits.max_edges),
    ] {
        if value == 0 || value > u32::MAX as usize {
            return Err(RankingError::InvalidParameter(name));
        }
    }
    graph
        .ids
        .key(graph.root)
        .map_err(|_| RankingError::InvalidGraph)?;
    let dense_hint = dense_hint_for(&graph.ids);
    let (mut excluded, non_propagating) = if let Some(policy) = policy {
        let (overmuted, non_propagating) =
            graph.compute_propagation_masks(dense_hint, policy, extra_non_propagating);
        (overmuted, Some(non_propagating))
    } else {
        (IdSet::with_dense_hint(dense_hint), None)
    };
    if let Some(blocked) = graph.muted_by_user.get(&graph.root) {
        for &target in blocked {
            excluded.insert(target);
        }
    }
    if let Some(root_reports) = graph
        .reported_by_user
        .get(&graph.root)
        .filter(|set| !set.is_empty())
    {
        let root_follows = graph.followed_by_user.get(&graph.root);
        for &target in root_reports {
            if !root_follows.is_some_and(|set| set.contains(target)) {
                excluded.insert(target);
            }
        }
    }
    excluded.remove(graph.root);

    let use_dense = dense_hint > 0 && (graph.root as usize) < dense_hint;
    let mut dense_pos = if use_dense {
        let mut table = vec![u32::MAX; dense_hint];
        table[graph.root as usize] = 0;
        table
    } else {
        Vec::new()
    };
    // Sparse IDs can come from imported/pruned graphs. Never allocate by max ID.
    let mut sparse_pos = if use_dense {
        IndexMap::new()
    } else {
        IndexMap::from([(graph.root, 0u32)])
    };
    let mut order = Vec::with_capacity(graph.ids.len().min(limits.max_nodes).min(65_536));
    order.push(graph.root);
    let mut offsets = Vec::with_capacity(order.capacity() + 1);
    offsets.push(0);
    let mut targets = Vec::new();
    let mut inspected = 0usize;
    let mut head = 0;
    while head < order.len() {
        let owner = order[head];
        let skip_outgoing = owner != graph.root
            && non_propagating
                .as_ref()
                .is_some_and(|set| set.contains(owner));
        if skip_outgoing {
            offsets.push(targets.len() as u32);
            head += 1;
            continue;
        }
        let follows = graph.followed_by_user.get(&owner);
        let muted = graph.muted_by_user.get(&owner).filter(|s| !s.is_empty());
        let count = follows
            .map_or(0, EdgeSet::len)
            .checked_add(muted.map_or(0, EdgeSet::len))
            .ok_or(RankingError::LimitExceeded("max_edges"))?;
        inspected = inspected
            .checked_add(count)
            .filter(|n| *n <= limits.max_edges)
            .ok_or(RankingError::LimitExceeded("max_edges"))?;
        if let Some(follows) = follows {
            let slice = follows.as_slice();
            targets.reserve(slice.len());
            if use_dense {
                for &target in slice {
                    if target == owner
                        || excluded.contains(target)
                        || muted.is_some_and(|s| s.contains(target))
                    {
                        continue;
                    }
                    let idx = target as usize;
                    let position = if idx < dense_pos.len() {
                        let existing = dense_pos[idx];
                        if existing != u32::MAX {
                            existing
                        } else {
                            if order.len() >= limits.max_nodes {
                                return Err(RankingError::LimitExceeded("max_nodes"));
                            }
                            let position = order.len() as u32;
                            dense_pos[idx] = position;
                            order.push(target);
                            position
                        }
                    } else {
                        return Err(RankingError::InvalidGraph);
                    };
                    targets.push(position);
                }
            } else {
                for &target in slice {
                    if target == owner
                        || excluded.contains(target)
                        || muted.is_some_and(|s| s.contains(target))
                    {
                        continue;
                    }
                    let position = if let Some(&position) = sparse_pos.get(&target) {
                        position
                    } else {
                        if order.len() >= limits.max_nodes {
                            return Err(RankingError::LimitExceeded("max_nodes"));
                        }
                        let position = order.len() as u32;
                        sparse_pos.insert(target, position);
                        order.push(target);
                        position
                    };
                    targets.push(position);
                }
            }
        }
        offsets.push(targets.len() as u32);
        head += 1;
    }
    let node_count = order.len();
    let mut keys = IndexSet::with_capacity(node_count);
    for id in order {
        keys.insert(
            graph
                .ids
                .str_owned(id)
                .map_err(|_| RankingError::InvalidGraph)?,
        );
    }
    if keys.len() != node_count {
        return Err(RankingError::InvalidGraph);
    }
    Ok(RankingSnapshot {
        keys,
        offsets,
        targets,
    })
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageRankStats {
    pub iterations: usize,
    pub converged: bool,
    pub residual: f64,
    pub work: usize,
    /// Active snapshot and numeric working buffer payload; excludes keys/hash
    /// tables and spare allocation capacity retained by a reused workspace.
    pub working_array_bytes: usize,
    /// Root's direct restart contribution to one follow, for a reference scale.
    pub direct_seed: f64,
}

/// A result borrows the immutable snapshot. A workspace result also borrows its
/// numeric buffers until dropped; `calculate_page_rank` owns its score buffer.
#[derive(Debug)]
pub struct PageRankResult<'a> {
    snapshot: &'a RankingSnapshot,
    scores: Cow<'a, [f64]>,
    pub stats: PageRankStats,
}

impl PageRankResult<'_> {
    pub fn root(&self) -> &str {
        self.snapshot.root()
    }
    /// Unknown/excluded keys return zero without registering graph IDs.
    pub fn get(&self, key: &str) -> f64 {
        self.snapshot
            .keys
            .get_index_of(key)
            .map_or(0.0, |i| self.scores[i])
    }
    /// Scores in the snapshot's `keys()` order.
    pub fn scores(&self) -> &[f64] {
        &self.scores
    }
}

/// Reuses numeric allocations across explicit calculations. It keeps no graph
/// or identity references, performs no background work, and resets every run.
#[derive(Debug, Default)]
pub struct PageRankWorkspace {
    current: Vec<f64>,
    next: Vec<f64>,
    scales: Vec<f64>,
}

impl PageRankWorkspace {
    /// Retained numeric allocation, including spare capacity from larger runs.
    /// Drop the workspace to release it; there is no global cache.
    pub fn buffer_capacity_bytes(&self) -> usize {
        (self.current.capacity() + self.next.capacity() + self.scales.capacity()) * size_of::<f64>()
    }

    pub fn calculate<'a>(
        &'a mut self,
        snapshot: &'a RankingSnapshot,
        options: PageRankOptions,
    ) -> Result<PageRankResult<'a>> {
        let stats = self.run(snapshot, options)?;
        Ok(PageRankResult {
            snapshot,
            scores: Cow::Borrowed(&self.current),
            stats,
        })
    }

    fn run(
        &mut self,
        snapshot: &RankingSnapshot,
        options: PageRankOptions,
    ) -> Result<PageRankStats> {
        for (name, value) in [
            ("damping", options.damping),
            ("tolerance", options.tolerance),
        ] {
            if !value.is_finite() || value <= 0.0 || value >= 1.0 {
                return Err(RankingError::InvalidParameter(name));
            }
        }
        if options.max_iterations == 0 || options.max_iterations > 10_000 {
            return Err(RankingError::InvalidParameter("max_iterations"));
        }
        if options.max_work == 0 {
            return Err(RankingError::InvalidParameter("max_work"));
        }
        let n = snapshot.node_count();
        let per_iteration = n
            .checked_add(snapshot.edge_count())
            .ok_or(RankingError::LimitExceeded("max_work"))?;
        let limit = options.max_iterations.min(options.max_work / per_iteration);
        if limit == 0 {
            return Err(RankingError::LimitExceeded("max_work"));
        }
        self.current.resize(n, 0.0);
        self.current.fill(0.0);
        self.current[0] = 1.0;
        self.next.resize(n, 0.0);
        self.next.fill(0.0);
        self.scales.resize(n, 0.0);
        for (scale, range) in self.scales.iter_mut().zip(snapshot.offsets.windows(2)) {
            let deg = (range[1] - range[0]) as usize;
            *scale = if deg == 0 {
                0.0
            } else {
                options.damping / deg as f64
            };
        }
        let mut iterations = 0;
        let mut residual = f64::INFINITY;
        let restart = 1.0 - options.damping;
        while iterations < limit && residual > options.tolerance {
            let mut dangling_sum = 0.0;
            let next = self.next.as_mut_slice();
            for ((range, &scale), &value) in snapshot
                .offsets
                .windows(2)
                .zip(&self.scales)
                .zip(&self.current)
            {
                if value == 0.0 {
                    continue;
                }
                if scale == 0.0 {
                    dangling_sum += value;
                } else {
                    let start = range[0] as usize;
                    let end = range[1] as usize;
                    let contribution = value * scale;
                    // Four independent destination updates per loop reduce
                    // loop overhead without unsafe indexing or reassociation.
                    let (chunks, remainder) = snapshot.targets[start..end].as_chunks::<4>();
                    for targets in chunks {
                        next[targets[0] as usize] += contribution;
                        next[targets[1] as usize] += contribution;
                        next[targets[2] as usize] += contribution;
                        next[targets[3] as usize] += contribution;
                    }
                    for &target in remainder {
                        next[target as usize] += contribution;
                    }
                }
            }
            next[0] += restart + options.damping * dangling_sum;
            // Clear the old vector during the residual pass, so it is ready as
            // the next destination after swapping; avoid a separate memory pass.
            residual = self
                .next
                .iter()
                .zip(&mut self.current)
                .map(|(a, b)| {
                    let difference = (a - *b).abs();
                    *b = 0.0;
                    difference
                })
                .sum();
            std::mem::swap(&mut self.current, &mut self.next);
            iterations += 1;
        }
        let direct_count = snapshot.offsets[1] as usize;
        Ok(PageRankStats {
            iterations,
            converged: residual <= options.tolerance,
            residual,
            work: iterations * per_iteration,
            working_array_bytes: snapshot.array_bytes() + 3 * n * size_of::<f64>(),
            direct_seed: if direct_count == 0 {
                0.0
            } else {
                (1.0 - options.damping) * options.damping / direct_count as f64
            },
        })
    }
}

pub fn calculate_page_rank(
    snapshot: &RankingSnapshot,
    options: PageRankOptions,
) -> Result<PageRankResult<'_>> {
    let mut workspace = PageRankWorkspace::default();
    let stats = workspace.run(snapshot, options)?;
    Ok(PageRankResult {
        snapshot,
        scores: Cow::Owned(workspace.current),
        stats,
    })
}
