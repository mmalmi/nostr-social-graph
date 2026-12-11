//! Configurable social-graph builders (`ppr` default, `bfs` optional) with
//! propagation-policy enforcement and optional progress reporting.
//!
//! All builders enforce [`PropagationPolicy`] (overmuted exclusion, root mutes,
//! active NIP-56 reports not negated by a root follow, bad-neighborhood bridge
//! suppression, and caller-supplied `extra_non_propagating` accounts such as
//! high-churn `kind 3` bots).
//!
//! In `Ppr` mode (default), hops `0..=ppr_bfs_warmup_distance` (default `2`)
//! are admitted by policy-filtered BFS and deeper hops (`>= 3`) are gated by
//! personalized PageRank mass (`score >= threshold_seed * ppr_min_rank_ratio`,
//! where `threshold_seed` caps small root out-degrees against the warmup neighborhood
//! so low-follow roots are not over-penalized), computed directly over dense
//! internal `u32` IDs without allocating or hashing pubkey strings for intermediate nodes.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::storage::IdSet;
use crate::{PropagationPolicy, SocialGraph, dense_hint_for};

pub const DEFAULT_PPR_DAMPING: f64 = 0.5;
pub const DEFAULT_PPR_MIN_RANK_RATIO: f64 = 1e-9;
pub const DEFAULT_PPR_BFS_WARMUP_DISTANCE: u32 = 2;
pub const DEFAULT_PPR_TOLERANCE: f64 = 1e-8;
pub const DEFAULT_PPR_MAX_ITERATIONS: usize = 64;
const PPR_THRESHOLD_REF_DIRECT_COUNT: usize = 200;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GraphBuilderMode {
    /// Policy-filtered BFS warmup (`0..=2`) + Personalized PageRank gating for deeper hops.
    #[default]
    Ppr,
    /// Policy-filtered breadth-first expansion without PageRank gating.
    Bfs,
}

impl GraphBuilderMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ppr => "ppr",
            Self::Bfs => "bfs",
        }
    }
}

impl fmt::Display for GraphBuilderMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for GraphBuilderMode {
    type Err = String;

    fn from_str(value: &str) -> std::result::Result<Self, Self::Err> {
        match value.trim().to_ascii_lowercase().as_str() {
            "ppr" | "pagerank" => Ok(Self::Ppr),
            "bfs" => Ok(Self::Bfs),
            other => Err(format!(
                "unknown graph builder mode '{other}' (expected 'ppr' or 'bfs')"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GraphBuildOptions {
    pub mode: GraphBuilderMode,
    pub max_distance: Option<u32>,
    pub policy: PropagationPolicy,
    /// Continuation probability for Personalized PageRank (`0 < damping < 1`).
    pub ppr_damping: f64,
    /// Minimum PPR score relative to `direct_seed` required beyond the BFS warmup hops.
    /// `0.0` admits all policy-passing reachable nodes.
    pub ppr_min_rank_ratio: f64,
    /// Hop distance through which policy-passing BFS nodes are always admitted before PPR gating.
    pub ppr_bfs_warmup_distance: u32,
    /// L1 convergence tolerance for PageRank power iteration.
    pub ppr_tolerance: f64,
    /// Maximum PageRank iterations.
    pub ppr_max_iterations: usize,
}

impl Default for GraphBuildOptions {
    fn default() -> Self {
        Self::ppr()
    }
}

impl GraphBuildOptions {
    pub fn ppr() -> Self {
        Self {
            mode: GraphBuilderMode::Ppr,
            max_distance: None,
            policy: PropagationPolicy::default(),
            ppr_damping: DEFAULT_PPR_DAMPING,
            ppr_min_rank_ratio: DEFAULT_PPR_MIN_RANK_RATIO,
            ppr_bfs_warmup_distance: DEFAULT_PPR_BFS_WARMUP_DISTANCE,
            ppr_tolerance: DEFAULT_PPR_TOLERANCE,
            ppr_max_iterations: DEFAULT_PPR_MAX_ITERATIONS,
        }
    }

    pub fn bfs() -> Self {
        Self {
            mode: GraphBuilderMode::Bfs,
            ..Self::ppr()
        }
    }

    fn sanitized_damping(&self) -> f64 {
        if self.ppr_damping.is_finite() && self.ppr_damping > 0.0 && self.ppr_damping < 1.0 {
            self.ppr_damping
        } else {
            DEFAULT_PPR_DAMPING
        }
    }

    fn sanitized_tolerance(&self) -> f64 {
        if self.ppr_tolerance.is_finite() && self.ppr_tolerance > 0.0 && self.ppr_tolerance < 1.0 {
            self.ppr_tolerance
        } else {
            DEFAULT_PPR_TOLERANCE
        }
    }

    fn sanitized_max_iterations(&self) -> usize {
        if self.ppr_max_iterations == 0 {
            DEFAULT_PPR_MAX_ITERATIONS
        } else {
            self.ppr_max_iterations.min(10_000)
        }
    }

    fn sanitized_min_rank_ratio(&self) -> f64 {
        if self.ppr_min_rank_ratio.is_finite() && self.ppr_min_rank_ratio > 0.0 {
            self.ppr_min_rank_ratio
        } else {
            0.0
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphBuildStage {
    PolicyMasks,
    FrontierBfs,
    PageRank,
    Finalize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GraphBuildProgress {
    pub stage: GraphBuildStage,
    /// Normalized overall progress in `[0.0, 1.0]`.
    pub progress: f64,
    pub completed: usize,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GraphBuildResult {
    pub users: Vec<String>,
    pub mode: GraphBuilderMode,
    pub direct_seed: f64,
    pub ppr_iterations: usize,
    pub ppr_converged: bool,
    pub candidate_nodes: usize,
    pub filtered_out_by_ppr: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DeepPruneStats {
    pub cleared_follow_lists: usize,
    pub cleared_mute_lists: usize,
    pub removed_users: usize,
}

struct CleanGraphPass {
    order: Vec<u32>,
    distances: Vec<u32>,
    non_propagating: IdSet,
    scores: Vec<f64>,
    direct_seed: f64,
    min_score: f64,
    ppr_iterations: usize,
    ppr_converged: bool,
    ran_ppr: bool,
}

impl SocialGraph {
    /// Build clean reachable users using the configured [`GraphBuildOptions`]
    /// (`Ppr` by default, `Bfs` optional), enforcing [`PropagationPolicy`] and
    /// `extra_non_propagating` (e.g. high-churn `kind 3` bots).
    pub fn build_graph_users(
        &self,
        options: &GraphBuildOptions,
        extra_non_propagating: &[String],
    ) -> GraphBuildResult {
        self.build_graph_users_with_progress(options, extra_non_propagating, |_| {})
    }

    /// Like [`SocialGraph::build_graph_users`], invoking `on_progress` as each
    /// builder stage advances.
    pub fn build_graph_users_with_progress<F>(
        &self,
        options: &GraphBuildOptions,
        extra_non_propagating: &[String],
        mut on_progress: F,
    ) -> GraphBuildResult
    where
        F: FnMut(GraphBuildProgress),
    {
        let pass = self.run_clean_graph_pass(options, extra_non_propagating, &mut on_progress);
        let candidate_nodes = pass.order.len();
        let mut users = Vec::with_capacity(candidate_nodes);
        let mut filtered_out_by_ppr = 0usize;
        let report_stride = (candidate_nodes / 8).max(4_096);

        for (idx, &id) in pass.order.iter().enumerate() {
            let admitted = !pass.ran_ppr
                || pass.distances[idx] <= options.ppr_bfs_warmup_distance
                || pass.scores[idx] >= pass.min_score;
            if admitted {
                if let Ok(pubkey) = self.ids.str_owned(id) {
                    users.push(pubkey);
                }
            } else {
                filtered_out_by_ppr += 1;
            }
            if idx > 0 && idx.is_multiple_of(report_stride) {
                let frac = idx as f64 / candidate_nodes.max(1) as f64;
                on_progress(GraphBuildProgress {
                    stage: GraphBuildStage::Finalize,
                    progress: 0.85 + 0.15 * frac,
                    completed: idx,
                    total: candidate_nodes,
                });
            }
        }
        on_progress(GraphBuildProgress {
            stage: GraphBuildStage::Finalize,
            progress: 1.0,
            completed: candidate_nodes,
            total: candidate_nodes,
        });

        GraphBuildResult {
            users,
            mode: options.mode,
            direct_seed: pass.direct_seed,
            ppr_iterations: pass.ppr_iterations,
            ppr_converged: pass.ppr_converged,
            candidate_nodes,
            filtered_out_by_ppr,
        }
    }

    /// Return the clean crawl frontier at `distance`, excluding overmuted users,
    /// bad-neighborhood bridges, `extra_non_propagating` accounts, and (in `Ppr`
    /// mode past `ppr_bfs_warmup_distance`) accounts below the PPR threshold.
    pub fn crawl_frontier_at_distance(
        &self,
        distance: u32,
        options: &GraphBuildOptions,
        extra_non_propagating: &[String],
    ) -> Vec<String> {
        self.crawl_frontier_at_distance_with_progress(
            distance,
            options,
            extra_non_propagating,
            |_| {},
        )
    }

    /// Like [`SocialGraph::crawl_frontier_at_distance`], with progress reporting.
    pub fn crawl_frontier_at_distance_with_progress<F>(
        &self,
        distance: u32,
        options: &GraphBuildOptions,
        extra_non_propagating: &[String],
        mut on_progress: F,
    ) -> Vec<String>
    where
        F: FnMut(GraphBuildProgress),
    {
        if distance == 0 {
            on_progress(GraphBuildProgress {
                stage: GraphBuildStage::Finalize,
                progress: 1.0,
                completed: 1,
                total: 1,
            });
            return self
                .ids
                .str_owned(self.root)
                .map(|root| vec![root])
                .unwrap_or_default();
        }

        let bounded = GraphBuildOptions {
            max_distance: Some(distance),
            ..*options
        };
        let pass = self.run_clean_graph_pass(&bounded, extra_non_propagating, &mut on_progress);
        let mut frontier = Vec::new();
        for (idx, &id) in pass.order.iter().enumerate() {
            if pass.distances[idx] != distance {
                continue;
            }
            if id != self.root && pass.non_propagating.contains(id) {
                continue;
            }
            if pass.ran_ppr
                && distance > options.ppr_bfs_warmup_distance
                && pass.scores[idx] < pass.min_score
            {
                continue;
            }
            if let Ok(pubkey) = self.ids.str_owned(id) {
                frontier.push(pubkey);
            }
        }
        on_progress(GraphBuildProgress {
            stage: GraphBuildStage::Finalize,
            progress: 1.0,
            completed: frontier.len(),
            total: frontier.len(),
        });
        frontier
    }

    /// Prune outgoing follow/mute lists of non-admitted deep (`> ppr_bfs_warmup_distance`)
    /// or unreachable users under `options`, then remove any non-root users left without
    /// incoming followers, mutes, or reports.
    ///
    /// Preserves all warmup (`<= ppr_bfs_warmup_distance`) users' lists so bad-neighborhood
    /// bridge and overmute detection remain exact, and preserves every admitted user's
    /// outgoing follow list so out-degrees, PPR scores, and `complete` revisions stay intact.
    pub fn prune_non_admitted_deep_follows(
        &mut self,
        options: &GraphBuildOptions,
        extra_non_propagating: &[String],
    ) -> DeepPruneStats {
        if options.mode != GraphBuilderMode::Ppr || options.sanitized_min_rank_ratio() <= 0.0 {
            return DeepPruneStats::default();
        }
        let pass = self.run_clean_graph_pass(options, extra_non_propagating, &mut |_| {});
        if !pass.ran_ppr {
            return DeepPruneStats::default();
        }

        let dense_hint = dense_hint_for(&self.ids);
        let mut keep_lists = IdSet::with_dense_hint(dense_hint);
        keep_lists.insert(self.root);
        for (&distance, users) in &self.users_by_follow_distance {
            if distance <= options.ppr_bfs_warmup_distance {
                for &id in users {
                    keep_lists.insert(id);
                }
            }
        }
        for (idx, &id) in pass.order.iter().enumerate() {
            if pass.distances[idx] <= options.ppr_bfs_warmup_distance
                || pass.scores[idx] >= pass.min_score
            {
                keep_lists.insert(id);
            }
        }

        let mut cleared_follow_lists = 0usize;
        let mut cleared_mute_lists = 0usize;
        let mut cleared_follow_owners = IdSet::with_dense_hint(dense_hint);
        let mut cleared_mute_owners = IdSet::with_dense_hint(dense_hint);

        self.followed_by_user.retain(|&owner, _| {
            if keep_lists.contains(owner) {
                true
            } else {
                cleared_follow_lists += 1;
                cleared_follow_owners.insert(owner);
                false
            }
        });
        if cleared_follow_lists > 0 {
            self.follow_list_created_at
                .retain(|&owner, _| !cleared_follow_owners.contains(owner));
            self.list_revisions
                .retain(|&(owner, kind), _| kind != 3 || !cleared_follow_owners.contains(owner));
            for followers in self.followers_by_user.values_mut() {
                followers.retain(|user| !cleared_follow_owners.contains(*user));
            }
            self.followers_by_user.retain(|_, set| !set.is_empty());
        }

        self.muted_by_user.retain(|&owner, _| {
            if keep_lists.contains(owner) {
                true
            } else {
                cleared_mute_lists += 1;
                cleared_mute_owners.insert(owner);
                false
            }
        });
        if cleared_mute_lists > 0 {
            self.mute_list_created_at
                .retain(|&owner, _| !cleared_mute_owners.contains(owner));
            self.list_revisions.retain(|&(owner, kind), _| {
                kind != 10_000 || !cleared_mute_owners.contains(owner)
            });
            for muters in self.user_muted_by.values_mut() {
                muters.retain(|user| !cleared_mute_owners.contains(*user));
            }
            self.user_muted_by.retain(|_, set| !set.is_empty());
        }

        let mut users_to_remove = HashSet::new();
        for (id, _) in self.ids.iter() {
            if id == self.root || keep_lists.contains(id) {
                continue;
            }
            if self
                .followers_by_user
                .get(&id)
                .is_some_and(|set| !set.is_empty())
            {
                continue;
            }
            if self
                .user_muted_by
                .get(&id)
                .is_some_and(|set| !set.is_empty())
                || self
                    .user_reported_by
                    .get(&id)
                    .is_some_and(|set| !set.is_empty())
            {
                continue;
            }
            users_to_remove.insert(id);
        }

        let removed_users = self.remove_users_by_id(&users_to_remove);
        if cleared_follow_lists > 0 || cleared_mute_lists > 0 || removed_users > 0 {
            self.invalidate_ppr_cache();
        }
        if cleared_follow_lists > 0 || removed_users > 0 {
            self.recalculate_follow_distances();
        }

        DeepPruneStats {
            cleared_follow_lists,
            cleared_mute_lists,
            removed_users,
        }
    }

    pub(crate) fn compute_ppr_admitted_set(&self) -> Option<IdSet> {
        if !self.ppr_min_rank_ratio.is_finite() || self.ppr_min_rank_ratio <= 0.0 {
            return None;
        }
        let has_deep = self
            .users_by_follow_distance
            .iter()
            .any(|(&d, users)| d > DEFAULT_PPR_BFS_WARMUP_DISTANCE && !users.is_empty());
        if !has_deep {
            return None;
        }
        let options = GraphBuildOptions {
            ppr_min_rank_ratio: self.ppr_min_rank_ratio,
            ..GraphBuildOptions::ppr()
        };
        let pass = self.run_clean_graph_pass(&options, &[], &mut |_| {});
        let mut admitted = IdSet::with_dense_hint(dense_hint_for(&self.ids));
        for (idx, &id) in pass.order.iter().enumerate() {
            if !pass.ran_ppr
                || pass.distances[idx] <= options.ppr_bfs_warmup_distance
                || pass.scores[idx] >= pass.min_score
            {
                admitted.insert(id);
            }
        }
        Some(admitted)
    }

    fn run_clean_graph_pass<F>(
        &self,
        options: &GraphBuildOptions,
        extra_non_propagating: &[String],
        on_progress: &mut F,
    ) -> CleanGraphPass
    where
        F: FnMut(GraphBuildProgress),
    {
        let total_hint = self.ids.len().max(1);
        on_progress(GraphBuildProgress {
            stage: GraphBuildStage::PolicyMasks,
            progress: 0.0,
            completed: 0,
            total: total_hint,
        });

        let dense_hint = dense_hint_for(&self.ids);
        let (mut excluded, non_propagating) =
            self.compute_propagation_masks(dense_hint, options.policy, extra_non_propagating);
        // Ensure root mutes and active root reports (not negated by root follow)
        // are always excluded even under custom overmute thresholds.
        if let Some(blocked) = self.muted_by_user.get(&self.root) {
            for &target in blocked {
                excluded.insert(target);
            }
        }
        if let Some(root_reports) = self
            .reported_by_user
            .get(&self.root)
            .filter(|set| !set.is_empty())
        {
            let root_follows = self.followed_by_user.get(&self.root);
            for &target in root_reports {
                if !root_follows.is_some_and(|set| set.contains(target)) {
                    excluded.insert(target);
                }
            }
        }
        excluded.remove(self.root);

        on_progress(GraphBuildProgress {
            stage: GraphBuildStage::PolicyMasks,
            progress: 0.10,
            completed: total_hint,
            total: total_hint,
        });

        let min_rank_ratio = options.sanitized_min_rank_ratio();
        let need_csr = options.mode == GraphBuilderMode::Ppr
            && min_rank_ratio > 0.0
            && options
                .max_distance
                .is_none_or(|max_d| max_d > options.ppr_bfs_warmup_distance);

        let use_dense = dense_hint > 0 && (self.root as usize) < dense_hint;
        let mut dense_pos = if use_dense {
            let mut table = vec![u32::MAX; dense_hint];
            table[self.root as usize] = 0;
            table
        } else {
            Vec::new()
        };
        let mut sparse_pos = if use_dense {
            HashMap::new()
        } else {
            HashMap::from([(self.root, 0u32)])
        };

        let init_cap = self.ids.len().clamp(16, 65_536);
        let mut order = Vec::with_capacity(init_cap);
        let mut distances = Vec::with_capacity(init_cap);
        order.push(self.root);
        distances.push(0u32);

        let mut offsets = if need_csr {
            let mut v = Vec::with_capacity(init_cap + 1);
            v.push(0u32);
            v
        } else {
            Vec::new()
        };
        let mut targets = Vec::<u32>::new();
        let mut max_reached_distance = 0u32;
        let bfs_span = if need_csr { 0.35 } else { 0.75 };
        let bfs_report_stride = (total_hint / 12).max(4_096);

        let mut head = 0usize;
        while head < order.len() {
            let owner = order[head];
            let distance = distances[head];
            let at_limit = options.max_distance.is_some_and(|max_d| distance >= max_d);
            let skip_outgoing = owner != self.root && non_propagating.contains(owner);

            if !skip_outgoing
                && (!at_limit || need_csr)
                && let Some(follows) = self.followed_by_user.get(&owner)
            {
                let slice = follows.as_slice();
                let next_distance = distance.saturating_add(1);
                if need_csr {
                    let muted = self.muted_by_user.get(&owner).filter(|s| !s.is_empty());
                    targets.reserve(slice.len());
                    if !at_limit {
                        if use_dense {
                            for &target in slice {
                                if target == owner
                                    || excluded.contains(target)
                                    || muted.is_some_and(|s| s.contains(target))
                                {
                                    continue;
                                }
                                let idx = target as usize;
                                if idx >= dense_pos.len() {
                                    continue;
                                }
                                let pos = dense_pos[idx];
                                let target_pos = if pos != u32::MAX {
                                    pos
                                } else {
                                    let new_pos = order.len() as u32;
                                    dense_pos[idx] = new_pos;
                                    order.push(target);
                                    distances.push(next_distance);
                                    if next_distance > max_reached_distance {
                                        max_reached_distance = next_distance;
                                    }
                                    new_pos
                                };
                                targets.push(target_pos);
                            }
                        } else {
                            for &target in slice {
                                if target == owner
                                    || excluded.contains(target)
                                    || muted.is_some_and(|s| s.contains(target))
                                {
                                    continue;
                                }
                                let target_pos = if let Some(&pos) = sparse_pos.get(&target) {
                                    pos
                                } else {
                                    let new_pos = order.len() as u32;
                                    sparse_pos.insert(target, new_pos);
                                    order.push(target);
                                    distances.push(next_distance);
                                    if next_distance > max_reached_distance {
                                        max_reached_distance = next_distance;
                                    }
                                    new_pos
                                };
                                targets.push(target_pos);
                            }
                        }
                    } else if use_dense {
                        // Level-order BFS guarantees every node at `<= max_distance`
                        // already has a position before any node at `max_distance` is popped.
                        for &target in slice {
                            if target == owner
                                || excluded.contains(target)
                                || muted.is_some_and(|s| s.contains(target))
                            {
                                continue;
                            }
                            let idx = target as usize;
                            if idx < dense_pos.len() {
                                let pos = dense_pos[idx];
                                if pos != u32::MAX {
                                    targets.push(pos);
                                }
                            }
                        }
                    } else {
                        for &target in slice {
                            if target == owner
                                || excluded.contains(target)
                                || muted.is_some_and(|s| s.contains(target))
                            {
                                continue;
                            }
                            if let Some(&pos) = sparse_pos.get(&target) {
                                targets.push(pos);
                            }
                        }
                    }
                } else if use_dense {
                    for &target in slice {
                        if excluded.contains(target) {
                            continue;
                        }
                        let idx = target as usize;
                        if idx < dense_pos.len() && dense_pos[idx] == u32::MAX {
                            let new_pos = order.len() as u32;
                            dense_pos[idx] = new_pos;
                            order.push(target);
                            distances.push(next_distance);
                            if next_distance > max_reached_distance {
                                max_reached_distance = next_distance;
                            }
                        }
                    }
                } else {
                    for &target in slice {
                        if excluded.contains(target) {
                            continue;
                        }
                        sparse_pos.entry(target).or_insert_with(|| {
                            let new_pos = order.len() as u32;
                            order.push(target);
                            distances.push(next_distance);
                            if next_distance > max_reached_distance {
                                max_reached_distance = next_distance;
                            }
                            new_pos
                        });
                    }
                }
            }

            if need_csr {
                offsets.push(targets.len() as u32);
            }
            head += 1;
            if head.is_multiple_of(bfs_report_stride) {
                let denom = order.len().max(1);
                let frac = (head as f64 / denom as f64).min(1.0);
                on_progress(GraphBuildProgress {
                    stage: GraphBuildStage::FrontierBfs,
                    progress: 0.10 + bfs_span * frac,
                    completed: head,
                    total: denom,
                });
            }
        }

        let n = order.len();
        on_progress(GraphBuildProgress {
            stage: GraphBuildStage::FrontierBfs,
            progress: 0.10 + bfs_span,
            completed: n,
            total: n,
        });

        let should_run_ppr = need_csr && max_reached_distance > options.ppr_bfs_warmup_distance;
        if !should_run_ppr {
            return CleanGraphPass {
                order,
                distances,
                non_propagating,
                scores: Vec::new(),
                direct_seed: 0.0,
                min_score: 0.0,
                ppr_iterations: 0,
                ppr_converged: true,
                ran_ppr: false,
            };
        }

        let damping = options.sanitized_damping();
        let tolerance = options.sanitized_tolerance();
        let max_iterations = options.sanitized_max_iterations();
        let (scores, direct_seed, ppr_iterations, ppr_converged) = run_dense_page_rank(
            &offsets,
            &targets,
            damping,
            tolerance,
            max_iterations,
            on_progress,
        );
        let direct_count = offsets.get(1).copied().unwrap_or(0) as usize;
        let warmup_count = distances
            .iter()
            .filter(|&&d| d > 0 && d <= options.ppr_bfs_warmup_distance)
            .count();
        let effective_direct_count =
            direct_count.max(warmup_count.min(PPR_THRESHOLD_REF_DIRECT_COUNT));
        let threshold_seed = if effective_direct_count == 0 {
            0.0
        } else {
            (1.0 - damping) * damping / effective_direct_count as f64
        };
        let min_score = threshold_seed * min_rank_ratio;

        CleanGraphPass {
            order,
            distances,
            non_propagating,
            scores,
            direct_seed,
            min_score,
            ppr_iterations,
            ppr_converged,
            ran_ppr: true,
        }
    }
}

fn run_dense_page_rank<F>(
    offsets: &[u32],
    targets: &[u32],
    damping: f64,
    tolerance: f64,
    max_iterations: usize,
    on_progress: &mut F,
) -> (Vec<f64>, f64, usize, bool)
where
    F: FnMut(GraphBuildProgress),
{
    let n = offsets.len().saturating_sub(1);
    if n == 0 {
        return (Vec::new(), 0.0, 0, true);
    }

    let mut current = vec![0.0f64; n];
    current[0] = 1.0;
    let mut next = vec![0.0f64; n];
    let mut scales = vec![0.0f64; n];
    for (scale, range) in scales.iter_mut().zip(offsets.windows(2)) {
        let deg = (range[1] - range[0]) as usize;
        *scale = if deg == 0 { 0.0 } else { damping / deg as f64 };
    }

    let restart = 1.0 - damping;
    let mut iterations = 0usize;
    let mut residual = f64::INFINITY;
    while iterations < max_iterations && residual > tolerance {
        let mut dangling_sum = 0.0;
        let next_slice = next.as_mut_slice();
        for ((range, &scale), &value) in offsets.windows(2).zip(&scales).zip(&current) {
            if value == 0.0 {
                continue;
            }
            if scale == 0.0 {
                dangling_sum += value;
            } else {
                let start = range[0] as usize;
                let end = range[1] as usize;
                let contribution = value * scale;
                let (chunks, remainder) = targets[start..end].as_chunks::<4>();
                for chunk in chunks {
                    next_slice[chunk[0] as usize] += contribution;
                    next_slice[chunk[1] as usize] += contribution;
                    next_slice[chunk[2] as usize] += contribution;
                    next_slice[chunk[3] as usize] += contribution;
                }
                for &target in remainder {
                    next_slice[target as usize] += contribution;
                }
            }
        }
        next_slice[0] += restart + damping * dangling_sum;
        residual = next
            .iter()
            .zip(&mut current)
            .map(|(a, b)| {
                let diff = (a - *b).abs();
                *b = 0.0;
                diff
            })
            .sum();
        std::mem::swap(&mut current, &mut next);
        iterations += 1;

        let iter_frac =
            (iterations as f64 / max_iterations.min(24).max(iterations) as f64).min(1.0);
        on_progress(GraphBuildProgress {
            stage: GraphBuildStage::PageRank,
            progress: 0.45 + 0.40 * iter_frac,
            completed: iterations,
            total: max_iterations,
        });
    }

    let direct_count = offsets[1] as usize;
    let direct_seed = if direct_count == 0 {
        0.0
    } else {
        (1.0 - damping) * damping / direct_count as f64
    };
    (current, direct_seed, iterations, residual <= tolerance)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NostrEvent;

    fn pk(n: u64) -> String {
        format!("{n:064x}")
    }

    fn follow_event(author: &str, targets: &[String], created_at: u64) -> NostrEvent {
        NostrEvent {
            id: String::new(),
            created_at,
            content: String::new(),
            kind: 3,
            pubkey: author.to_string(),
            sig: String::new(),
            tags: targets
                .iter()
                .map(|target| vec!["p".to_string(), target.clone()])
                .collect(),
        }
    }

    fn mute_event(author: &str, targets: &[String], created_at: u64) -> NostrEvent {
        NostrEvent {
            id: String::new(),
            created_at,
            content: String::new(),
            kind: 10_000,
            pubkey: author.to_string(),
            sig: String::new(),
            tags: targets
                .iter()
                .map(|target| vec!["p".to_string(), target.clone()])
                .collect(),
        }
    }

    #[test]
    fn ppr_default_blocks_diluted_sybil_swarm_while_keeping_organic_users() {
        let root = pk(1);
        let mut graph = SocialGraph::new(&root);

        // Root follows 20 honest friends (hop 1)
        let friends: Vec<String> = (10..30).map(pk).collect();
        graph.handle_event(&follow_event(&root, &friends, 100), true, 1.0);

        // Friend 0 follows 200 hop-2 accounts, including organic peers and one feeder parent
        let hop2: Vec<String> = (1_000..1_200).map(pk).collect();
        graph.handle_event(&follow_event(&friends[0], &hop2, 101), true, 1.0);

        let organic_h3 = pk(2_000);
        let organic_h4 = pk(2_001);
        for h2 in &hop2[..5] {
            graph.handle_event(
                &follow_event(h2, std::slice::from_ref(&organic_h3), 102),
                true,
                1.0,
            );
        }
        graph.handle_event(
            &follow_event(&organic_h3, std::slice::from_ref(&organic_h4), 103),
            true,
            1.0,
        );

        // Diluted sybil chain: hop2[199] follows 4,000 accounts including sybil_feeder,
        // and sybil_feeder follows 4,000 sybil bots.
        let sybil_feeder = pk(3_000);
        let mut h2_spam_follows: Vec<String> = (3_000..7_000).map(pk).collect();
        h2_spam_follows[0] = sybil_feeder.clone();
        graph.handle_event(&follow_event(&hop2[199], &h2_spam_follows, 104), true, 1.0);

        let sybil_bots: Vec<String> = (10_000..14_000).map(pk).collect();
        graph.handle_event(&follow_event(&sybil_feeder, &sybil_bots, 105), true, 1.0);

        let bfs = graph.build_graph_users(&GraphBuildOptions::bfs(), &[]);
        assert!(bfs.users.contains(&sybil_bots[0]));
        assert!(bfs.users.contains(&organic_h4));

        // Default PPR drops the ultra-diluted hop-4 sybil swarm while keeping organic hop-3/hop-4.
        let ppr = graph.build_graph_users(&GraphBuildOptions::ppr(), &[]);
        assert!(ppr.users.contains(&organic_h3));
        assert!(ppr.users.contains(&organic_h4));
        assert!(!ppr.users.contains(&sybil_bots[0]));
        assert!(ppr.filtered_out_by_ppr >= 4_000);

        // Crawl frontier at distance 4 skips the diluted sybil swarm in PPR mode.
        let frontier_ppr = graph.crawl_frontier_at_distance(4, &GraphBuildOptions::ppr(), &[]);
        assert!(frontier_ppr.contains(&organic_h4));
        assert!(!frontier_ppr.contains(&sybil_bots[0]));
    }

    #[test]
    fn ppr_preserves_overmuted_bad_neighborhood_bridge_and_extra_churn_rules() {
        let root = pk(1);
        let honest = pk(2);
        let bridge = pk(3);
        let churn_bot = pk(4);
        let honest_child = pk(5);
        let bridge_child = pk(6);
        let churn_child = pk(7);

        let mut graph = SocialGraph::new(&root);
        graph.handle_event(
            &follow_event(
                &root,
                &[honest.clone(), bridge.clone(), churn_bot.clone()],
                100,
            ),
            true,
            1.0,
        );
        // 10 overmuted accounts muted directly by root
        let spammers: Vec<String> = (100..110).map(pk).collect();
        graph.handle_event(&mute_event(&root, &spammers, 101), true, 1.0);

        // Bridge follows all 10 spammers + bridge_child (10/11 >= 10%)
        let mut bridge_follows = spammers.clone();
        bridge_follows.push(bridge_child.clone());
        graph.handle_event(&follow_event(&bridge, &bridge_follows, 102), true, 1.0);

        // Churn bot follows churn_child; honest follows honest_child
        graph.handle_event(
            &follow_event(&churn_bot, std::slice::from_ref(&churn_child), 103),
            true,
            1.0,
        );
        graph.handle_event(
            &follow_event(&honest, std::slice::from_ref(&honest_child), 104),
            true,
            1.0,
        );

        let extra = vec![churn_bot.clone()];
        for options in [GraphBuildOptions::ppr(), GraphBuildOptions::bfs()] {
            let built = graph.build_graph_users(&options, &extra);
            assert!(built.users.contains(&honest_child));
            assert!(built.users.contains(&bridge));
            assert!(
                !built.users.contains(&spammers[0]),
                "overmuted node must be excluded in {:?}",
                options.mode
            );
            assert!(
                !built.users.contains(&bridge_child),
                "must not extend from bad-neighborhood bridge in {:?}",
                options.mode
            );
            assert!(
                !built.users.contains(&churn_child),
                "must not extend from high-churn bot in {:?}",
                options.mode
            );

            let d1_frontier = graph.crawl_frontier_at_distance(1, &options, &extra);
            assert!(d1_frontier.contains(&honest));
            assert!(!d1_frontier.contains(&bridge));
            assert!(!d1_frontier.contains(&churn_bot));
        }
    }

    #[test]
    fn progress_callback_reports_monotonic_stages_to_completion() {
        let root = pk(1);
        let a = pk(2);
        let b = pk(3);
        let c = pk(4);
        let d = pk(5);
        let mut graph = SocialGraph::new(&root);
        graph.handle_event(
            &follow_event(&root, std::slice::from_ref(&a), 100),
            true,
            1.0,
        );
        graph.handle_event(&follow_event(&a, std::slice::from_ref(&b), 101), true, 1.0);
        graph.handle_event(&follow_event(&b, std::slice::from_ref(&c), 102), true, 1.0);
        graph.handle_event(&follow_event(&c, std::slice::from_ref(&d), 103), true, 1.0);

        let mut events = Vec::new();
        let res = graph.build_graph_users_with_progress(&GraphBuildOptions::ppr(), &[], |p| {
            events.push(p);
        });
        assert!(res.users.contains(&d));
        assert!(!events.is_empty());
        assert_eq!(events.last().unwrap().stage, GraphBuildStage::Finalize);
        assert!((events.last().unwrap().progress - 1.0).abs() < 1e-9);
        for pair in events.windows(2) {
            assert!(
                pair[1].progress + 1e-9 >= pair[0].progress,
                "progress regressed: {:?} -> {:?}",
                pair[0],
                pair[1]
            );
        }
    }

    #[test]
    fn prune_non_admitted_deep_follows_removes_airdrop_swarm_and_preserves_admitted_outdegrees() {
        let root = pk(1);
        let d1_clean = pk(2);
        let d2_legit = pk(3);
        let d3_legit = pk(4);
        let d4_legit = pk(5);
        let d2_mass = pk(6);
        let d3_airdrop_entry = pk(7);

        let mut graph = SocialGraph::new(&root);
        graph.handle_event(
            &follow_event(&root, std::slice::from_ref(&d1_clean), 100),
            true,
            1.0,
        );
        // d1 -> d2_legit + d2_mass + 80 peers so d2_mass gets modest mass
        let mut d1_follows = vec![d2_legit.clone(), d2_mass.clone()];
        for i in 100..180 {
            d1_follows.push(pk(i));
        }
        graph.handle_event(&follow_event(&d1_clean, &d1_follows, 101), true, 1.0);

        // Legitimate small community d2_legit -> d3_legit -> d4_legit
        graph.handle_event(
            &follow_event(&d2_legit, std::slice::from_ref(&d3_legit), 102),
            true,
            1.0,
        );
        graph.handle_event(
            &follow_event(&d3_legit, std::slice::from_ref(&d4_legit), 103),
            true,
            1.0,
        );

        // Mass follower at d2 follows 250 accounts including d3_airdrop_entry
        let mut d2_mass_follows = vec![d3_airdrop_entry.clone()];
        for i in 1_000..1_250 {
            d2_mass_follows.push(pk(i));
        }
        graph.handle_event(&follow_event(&d2_mass, &d2_mass_follows, 104), true, 1.0);

        // d3_airdrop_entry fans out to 300 d4 bots (well below 1e-6 threshold we'll use in test)
        let d4_bots: Vec<String> = (2_000..2_300).map(pk).collect();
        let mut entry_ev = follow_event(&d3_airdrop_entry, &d4_bots, 105);
        entry_ev.id = pk(99_001);
        graph.handle_event(&entry_ev, true, 1.0);

        // First two d4 bots fan out into 100 d5 airdrop bots with mutual cycles among d5
        let d5_bots: Vec<String> = (3_000..3_100).map(pk).collect();
        graph.handle_event(&follow_event(&d4_bots[0], &d5_bots[..60], 106), true, 1.0);
        graph.handle_event(&follow_event(&d4_bots[1], &d5_bots[40..], 107), true, 1.0);
        graph.handle_event(
            &follow_event(&d5_bots[0], std::slice::from_ref(&d5_bots[1]), 108),
            true,
            1.0,
        );
        graph.handle_event(
            &follow_event(&d5_bots[1], std::slice::from_ref(&d5_bots[0]), 109),
            true,
            1.0,
        );

        let options = GraphBuildOptions {
            ppr_min_rank_ratio: 1e-5,
            ..GraphBuildOptions::ppr()
        };
        let built_before = graph.build_graph_users(&options, &[]);
        assert!(built_before.users.contains(&d4_legit));
        assert!(built_before.users.contains(&d3_airdrop_entry));
        assert!(!built_before.users.contains(&d4_bots[0]));
        assert!(!built_before.users.contains(&d5_bots[0]));

        let stats = graph.prune_non_admitted_deep_follows(&options, &[]);
        assert_eq!(stats.cleared_follow_lists, 4); // d4_bots[0], d4_bots[1], d5_bots[0], d5_bots[1]
        assert_eq!(stats.removed_users, d5_bots.len());
        // All 100 d5 bots (including cyclic ones) are gone
        for bot in &d5_bots {
            assert_eq!(graph.get_follow_distance(bot), 1000);
        }
        // d3_airdrop_entry keeps its exact out-degree (300) and complete revision
        assert_eq!(graph.get_followed_by_user(&d3_airdrop_entry).len(), 300);
        assert!(
            graph
                .get_list_revision(&d3_airdrop_entry, 3)
                .expect("revision")
                .complete
        );
        // d4_bots lost their outgoing follow lists
        assert!(graph.get_followed_by_user(&d4_bots[0]).is_empty());
        // Legitimate community stays intact with identical PPR admission
        let built_after = graph.build_graph_users(&options, &[]);
        assert_eq!(built_before.users, built_after.users);
        // Second prune is idempotent
        let second = graph.prune_non_admitted_deep_follows(&options, &[]);
        assert_eq!(second, DeepPruneStats::default());
    }

    #[test]
    fn get_follow_distance_enforces_ppr_by_default_without_distance_cap() {
        let root = pk(1);
        let d1 = pk(2);
        let d2_legit = pk(3);
        let d3_legit = pk(4);
        let d4_legit = pk(5);
        let d5_legit = pk(6);
        let d6_legit = pk(7);
        let d2_mass = pk(8);
        let d3_entry = pk(9);

        let mut graph = SocialGraph::new(&root);
        assert_eq!(graph.get_ppr_min_rank_ratio(), DEFAULT_PPR_MIN_RANK_RATIO);

        graph.handle_event(&follow_event(&root, std::slice::from_ref(&d1), 100), true, 1.0);
        let mut d1_follows = vec![d2_legit.clone(), d2_mass.clone()];
        for i in 100..300 {
            d1_follows.push(pk(i));
        }
        graph.handle_event(&follow_event(&d1, &d1_follows, 101), true, 1.0);
        graph.handle_event(
            &follow_event(&d2_legit, std::slice::from_ref(&d3_legit), 102),
            true,
            1.0,
        );
        graph.handle_event(
            &follow_event(&d3_legit, std::slice::from_ref(&d4_legit), 103),
            true,
            1.0,
        );
        graph.handle_event(
            &follow_event(&d4_legit, std::slice::from_ref(&d5_legit), 104),
            true,
            1.0,
        );
        graph.handle_event(
            &follow_event(&d5_legit, std::slice::from_ref(&d6_legit), 105),
            true,
            1.0,
        );
        // 2-hop Sybil tree (like tree842 -> cinder636 -> airdrop bots): 500 x 500 x 500 fanout
        let mut d2_mass_follows = vec![d3_entry.clone()];
        for i in 1_000..1_500 {
            d2_mass_follows.push(pk(i));
        }
        graph.handle_event(&follow_event(&d2_mass, &d2_mass_follows, 106), true, 1.0);
        let d4_bots: Vec<String> = (10_000..10_500).map(pk).collect();
        graph.handle_event(&follow_event(&d3_entry, &d4_bots, 107), true, 1.0);
        let d5_bots: Vec<String> = (20_000..20_500).map(pk).collect();
        graph.handle_event(&follow_event(&d4_bots[0], &d5_bots, 108), true, 1.0);

        // By default (1e-9 PPR, no distance cap): deep organic hops stay visible, diluted Sybil bots are gated
        assert_eq!(graph.get_follow_distance(&d2_mass), 2);
        assert_eq!(graph.get_follow_distance(&d4_legit), 4);
        assert_eq!(graph.get_follow_distance(&d5_legit), 5);
        assert_eq!(graph.get_follow_distance(&d6_legit), 6);
        assert_eq!(graph.get_follow_distance(&d5_bots[0]), 1000);
        assert_eq!(graph.get_raw_follow_distance(&d5_bots[0]), 5);
        let d5_users = graph.get_users_by_follow_distance(5);
        assert!(d5_users.contains(&d5_legit));
        assert!(!d5_users.contains(&d5_bots[0]));

        // Mutating graph to connect d2_legit -> d5_bots[0] invalidates cache and admits it
        graph.handle_event(
            &follow_event(&d2_legit, &[d3_legit.clone(), d5_bots[0].clone()], 109),
            true,
            1.0,
        );
        assert_eq!(graph.get_follow_distance(&d5_bots[0]), 3);

        // Disabling PPR admission restores raw BFS distances for remaining d5 bots
        graph.set_ppr_min_rank_ratio(0.0);
        assert_eq!(graph.get_follow_distance(&d5_bots[1]), 5);
    }

    #[test]
    fn low_follow_root_is_not_over_penalized_for_deeper_organic_hops() {
        let root = pk(1);
        let hub = pk(2);
        let mut graph = SocialGraph::new(&root);
        // Root follows only 1 hub; hub follows 300 users; one of them follows 300 users;
        // one of those follows 300 users; one of those follows a hop-5 organic user.
        graph.handle_event(&follow_event(&root, std::slice::from_ref(&hub), 100), true, 1.0);
        let d2: Vec<String> = (100..400).map(pk).collect();
        graph.handle_event(&follow_event(&hub, &d2, 101), true, 1.0);
        let d3: Vec<String> = (1_000..1_300).map(pk).collect();
        graph.handle_event(&follow_event(&d2[0], &d3, 102), true, 1.0);
        let d4: Vec<String> = (2_000..2_300).map(pk).collect();
        graph.handle_event(&follow_event(&d3[0], &d4, 103), true, 1.0);
        let d5_organic = pk(9_999);
        graph.handle_event(
            &follow_event(&d4[0], std::slice::from_ref(&d5_organic), 104),
            true,
            1.0,
        );

        let built = graph.build_graph_users(&GraphBuildOptions::ppr(), &[]);
        assert!(
            built.users.contains(&d5_organic),
            "low-follow root should still admit organic hop-5 user through a normal hub"
        );
    }
}
