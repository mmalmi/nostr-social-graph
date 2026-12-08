//! Rolling 64-hour `kind 3` follow-list churn tracker.
//!
//! Automated follow-rotation bots (which continuously add and remove a few
//! follows every hour across unrelated pubkeys) look normal in any static graph
//! snapshot. Tracking per-author 64-hour bitmasks of distinct hours with
//! follow additions and removals flags such bots with ~24 bytes per recently
//! active author and zero extra relay queries.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;

use nostr_social_graph::FollowListUpdate;
use serde::{Deserialize, Serialize};

pub const DEFAULT_CHURN_MIN_ADD_HOURS: u32 = 6;
pub const DEFAULT_CHURN_MIN_REMOVE_HOURS: u32 = 6;
const WINDOW_HOURS: u64 = 64;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FollowChurnEntry {
    pub last_hour: u64,
    pub add_hours: u64,
    pub remove_hours: u64,
}

impl FollowChurnEntry {
    #[inline]
    fn shifted_masks(&self, now_hour: u64) -> (u64, u64) {
        let delta = now_hour.saturating_sub(self.last_hour);
        if delta >= WINDOW_HOURS {
            (0, 0)
        } else {
            (self.add_hours << delta, self.remove_hours << delta)
        }
    }

    fn record(&mut self, hour: u64, added: bool, removed: bool) {
        if !added && !removed {
            return;
        }
        if self.add_hours == 0 && self.remove_hours == 0 {
            self.last_hour = hour;
            self.add_hours = u64::from(added);
            self.remove_hours = u64::from(removed);
            return;
        }
        if hour >= self.last_hour {
            let delta = hour - self.last_hour;
            if delta >= WINDOW_HOURS {
                self.add_hours = 0;
                self.remove_hours = 0;
            } else if delta > 0 {
                self.add_hours <<= delta;
                self.remove_hours <<= delta;
            }
            self.last_hour = hour;
            if added {
                self.add_hours |= 1;
            }
            if removed {
                self.remove_hours |= 1;
            }
        } else {
            let age = self.last_hour - hour;
            if age < WINDOW_HOURS {
                let bit = 1u64 << age;
                if added {
                    self.add_hours |= bit;
                }
                if removed {
                    self.remove_hours |= bit;
                }
            }
        }
    }

    #[inline]
    fn is_high_churn(&self, now_hour: u64, min_add_hours: u32, min_remove_hours: u32) -> bool {
        let (adds, removes) = self.shifted_masks(now_hour);
        adds.count_ones() >= min_add_hours && removes.count_ones() >= min_remove_hours
    }

    #[inline]
    fn is_empty_at(&self, now_hour: u64) -> bool {
        let (adds, removes) = self.shifted_masks(now_hour);
        (adds | removes) == 0
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FollowChurnTracker {
    #[serde(default = "default_min_add_hours")]
    pub min_add_hours: u32,
    #[serde(default = "default_min_remove_hours")]
    pub min_remove_hours: u32,
    #[serde(default)]
    entries: HashMap<String, FollowChurnEntry>,
}

fn default_min_add_hours() -> u32 {
    DEFAULT_CHURN_MIN_ADD_HOURS
}

fn default_min_remove_hours() -> u32 {
    DEFAULT_CHURN_MIN_REMOVE_HOURS
}

impl Default for FollowChurnTracker {
    fn default() -> Self {
        Self::new(DEFAULT_CHURN_MIN_ADD_HOURS, DEFAULT_CHURN_MIN_REMOVE_HOURS)
    }
}

impl FollowChurnTracker {
    pub fn new(min_add_hours: u32, min_remove_hours: u32) -> Self {
        Self {
            min_add_hours,
            min_remove_hours,
            entries: HashMap::new(),
        }
    }

    pub fn load_or_default(path: &Path) -> Self {
        let Ok(bytes) = fs::read(path) else {
            return Self::default();
        };
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    pub fn save_atomic(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let bytes = serde_json::to_vec(self).map_err(std::io::Error::other)?;
        let mut stage = tempfile::Builder::new().tempfile_in(parent)?;
        stage.write_all(&bytes)?;
        stage.as_file().sync_all()?;
        stage.persist(path).map_err(|err| err.error)?;
        Ok(())
    }

    /// Record a follow-list update. Only replacements of an existing list that
    /// actually added or removed at least one follow count toward churn.
    pub fn record_update(&mut self, pubkey: &str, event_created_at: u64, update: FollowListUpdate) {
        if !update.replaced_existing || (update.added == 0 && update.removed == 0) {
            return;
        }
        let hour = event_created_at / 3600;
        let entry = self.entries.entry(pubkey.to_ascii_lowercase()).or_default();
        entry.record(hour, update.added > 0, update.removed > 0);
    }

    pub fn is_high_churn(&self, pubkey: &str, now_secs: u64) -> bool {
        let now_hour = now_secs / 3600;
        self.entries
            .get(&pubkey.to_ascii_lowercase())
            .is_some_and(|entry| {
                entry.is_high_churn(now_hour, self.min_add_hours, self.min_remove_hours)
            })
    }

    pub fn high_churn_pubkeys(&self, now_secs: u64) -> Vec<String> {
        let now_hour = now_secs / 3600;
        let mut flagged: Vec<String> = self
            .entries
            .iter()
            .filter(|&(_, entry)| {
                entry.is_high_churn(now_hour, self.min_add_hours, self.min_remove_hours)
            })
            .map(|(pubkey, _)| pubkey.clone())
            .collect();
        flagged.sort_unstable();
        flagged
    }

    pub fn prune_stale(&mut self, now_secs: u64) -> usize {
        let now_hour = now_secs / 3600;
        let before = self.entries.len();
        self.entries.retain(|_, entry| !entry.is_empty_at(now_hour));
        before - self.entries.len()
    }

    pub fn tracked_count(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hourly_add_and_remove_bot_is_flagged_and_decays_after_window() {
        let mut tracker = FollowChurnTracker::default();
        let base_hour = 500_000u64;
        for h in 0..6 {
            let ts = (base_hour + h) * 3600 + 300;
            tracker.record_update(
                "bot",
                ts,
                FollowListUpdate {
                    replaced_existing: true,
                    added: 1,
                    removed: 1,
                },
            );
        }
        assert!(tracker.is_high_churn("bot", (base_hour + 6) * 3600));
        assert_eq!(
            tracker.high_churn_pubkeys((base_hour + 6) * 3600),
            vec!["bot".to_string()]
        );

        // Once enough hours pass that fewer than 6 active hours remain in the 64h window, it clears.
        assert!(!tracker.is_high_churn("bot", (base_hour + 65) * 3600));
        // After the full 64h window elapses past the last event, pruning removes the entry.
        assert_eq!(tracker.prune_stale((base_hour + 70) * 3600), 1);
        assert_eq!(tracker.tracked_count(), 0);
    }

    #[test]
    fn normal_human_bulk_cleanup_in_one_hour_or_adds_only_is_not_flagged() {
        let mut tracker = FollowChurnTracker::default();
        let base_hour = 500_000u64;
        // 20 follow/unfollow clicks in one sitting (1 distinct hour).
        for i in 0..20 {
            tracker.record_update(
                "human_cleanup",
                base_hour * 3600 + i * 10,
                FollowListUpdate {
                    replaced_existing: true,
                    added: 1,
                    removed: 1,
                },
            );
        }
        // Adding follows across 10 different hours without removals.
        for h in 0..10 {
            tracker.record_update(
                "human_growing",
                (base_hour + h) * 3600 + 10,
                FollowListUpdate {
                    replaced_existing: true,
                    added: 3,
                    removed: 0,
                },
            );
        }
        // Initial follow-list hydration does not count as churn.
        for h in 0..10 {
            tracker.record_update(
                "initial_only",
                (base_hour + h) * 3600 + 10,
                FollowListUpdate {
                    replaced_existing: false,
                    added: 50,
                    removed: 50,
                },
            );
        }
        let now = (base_hour + 10) * 3600;
        assert!(!tracker.is_high_churn("human_cleanup", now));
        assert!(!tracker.is_high_churn("human_growing", now));
        assert!(!tracker.is_high_churn("initial_only", now));
    }

    #[test]
    fn persists_and_restores_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("follow-churn.json");
        let mut tracker = FollowChurnTracker::default();
        let base_hour = 500_000u64;
        for h in 0..6 {
            tracker.record_update(
                "bot",
                (base_hour + h) * 3600 + 60,
                FollowListUpdate {
                    replaced_existing: true,
                    added: 2,
                    removed: 1,
                },
            );
        }
        tracker.save_atomic(&path).unwrap();
        let restored = FollowChurnTracker::load_or_default(&path);
        assert!(restored.is_high_churn("bot", (base_hour + 6) * 3600));
    }
}
