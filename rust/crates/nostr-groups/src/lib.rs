#![doc = include_str!("../README.md")]

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, ensure};
use nostr::{Event, EventId, Kind, PublicKey, Tag, Timestamp, UnsignedEvent};

#[cfg(feature = "sharing")]
mod sharing;
#[cfg(feature = "sharing")]
pub use sharing::*;

const FACT_OP: Kind = Kind::Custom(7368);
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// All active keys, including admins. A protected owner, if chosen, is permanent.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roster {
    pub members: BTreeSet<PublicKey>,
    pub admins: BTreeSet<PublicKey>,
    pub owner: Option<PublicKey>,
}

impl Roster {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.admins.is_empty() && self.admins.is_subset(&self.members),
            "invalid group admins"
        );
        if let Some(owner) = self.owner {
            ensure!(self.admins.contains(&owner), "owner must be an admin");
        }
        for member in &self.members {
            member.xonly()?;
        }
        Ok(())
    }
}

/// A verified roster revision. Epoch is the SHA-256 digest of a fresh 32-byte key.
#[derive(Debug)]
pub struct Revision {
    pub id: EventId,
    pub parents: BTreeSet<EventId>,
    pub depth: usize,
    pub roster: Roster,
    pub epoch: Option<[u8; 32]>,
}

fn draft(
    author: PublicKey,
    subject: &str,
    roster: &Roster,
    parents: &BTreeSet<EventId>,
    created_at: Timestamp,
    epoch: Option<[u8; 32]>,
) -> Result<UnsignedEvent> {
    ensure!(
        created_at.as_secs() <= MAX_SAFE_INTEGER,
        "invalid group timestamp"
    );
    roster.validate()?;
    let mut tags = vec![
        Tag::parse(["i", subject, "subject"])?,
        Tag::parse(["type", "group_roster_v1"])?,
    ];
    for id in parents {
        tags.push(Tag::parse(["e", &id.to_hex(), "", "replace"])?);
    }
    for key in &roster.members {
        tags.push(Tag::parse(["member", &key.to_hex()])?);
    }
    for key in &roster.admins {
        tags.push(Tag::parse(["admin", &key.to_hex()])?);
    }
    if let Some(owner) = roster.owner {
        tags.push(Tag::parse(["owner", &owner.to_hex()])?);
    }
    if let Some(epoch) = epoch {
        tags.push(Tag::parse(["epoch", &hex::encode(epoch)])?);
    }
    Ok(UnsignedEvent::new(author, created_at, FACT_OP, tags, ""))
}

/// Sign with the founder's Nostr signer and pin the resulting event ID.
pub fn genesis_draft(
    author: PublicKey,
    roster: &Roster,
    created_at: Timestamp,
    epoch: Option<[u8; 32]>,
) -> Result<UnsignedEvent> {
    ensure!(
        roster.admins.contains(&author) && roster.owner.is_none_or(|key| key == author),
        "invalid founder"
    );
    let mut salt = [0; 32];
    getrandom::fill(&mut salt).map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    let subject = format!("group:{}", hex::encode(salt));
    draft(
        author,
        &subject,
        roster,
        &BTreeSet::new(),
        created_at,
        epoch,
    )
}

struct Node {
    event: Event,
    revision: Revision,
}

fn parse(event: Event) -> Result<(String, Node)> {
    ensure!(
        event.kind == FACT_OP && event.content.is_empty(),
        "invalid group event"
    );
    event.verify()?;
    let values = |name: &'static str| {
        event
            .tags
            .iter()
            .filter(move |t| t.as_slice()[0] == name)
            .filter_map(|t| t.content())
    };
    let subject = values("i").next().unwrap_or_default().to_owned();
    let salt = subject.strip_prefix("group:").unwrap_or_default();
    ensure!(
        salt.len() == 64 && hex::encode(hex::decode(salt)?) == salt,
        "invalid group subject"
    );
    let roster = Roster {
        members: values("member")
            .map(PublicKey::from_hex)
            .collect::<Result<_, _>>()?,
        admins: values("admin")
            .map(PublicKey::from_hex)
            .collect::<Result<_, _>>()?,
        owner: values("owner")
            .next()
            .map(PublicKey::from_hex)
            .transpose()?,
    };
    let parents = values("e")
        .map(EventId::from_hex)
        .collect::<Result<_, _>>()?;
    let epoch = values("epoch")
        .next()
        .map(|value| {
            let mut bytes = [0; 32];
            hex::decode_to_slice(value, &mut bytes)?;
            Ok::<_, hex::FromHexError>(bytes)
        })
        .transpose()?;
    let expected = draft(
        event.pubkey,
        &subject,
        &roster,
        &parents,
        event.created_at,
        epoch,
    )?;
    ensure!(expected.tags == event.tags, "noncanonical group tags");
    let revision = Revision {
        id: event.id,
        parents,
        roster,
        epoch,
        depth: 0,
    };
    Ok((subject, Node { event, revision }))
}

/// A verified history. Persist all accepted events, including concurrent branches.
pub struct Group {
    genesis: EventId,
    subject: String,
    nodes: BTreeMap<EventId, Node>,
    heads: BTreeSet<EventId>,
    epochs: BTreeSet<[u8; 32]>,
}

impl Group {
    pub fn new(genesis: Event, pinned_id: EventId) -> Result<Self> {
        let (subject, node) = parse(genesis)?;
        let founder = node.event.pubkey;
        let rev = &node.revision;
        ensure!(
            rev.id == pinned_id
                && rev.parents.is_empty()
                && rev.roster.admins.contains(&founder)
                && rev.roster.owner.is_none_or(|owner| owner == founder),
            "untrusted group genesis"
        );
        Ok(Self {
            genesis: pinned_id,
            subject,
            heads: BTreeSet::from([pinned_id]),
            epochs: rev.epoch.into_iter().collect(),
            nodes: BTreeMap::from([(pinned_id, node)]),
        })
    }

    pub fn id(&self) -> EventId {
        self.genesis
    }

    pub fn heads(&self) -> &BTreeSet<EventId> {
        &self.heads
    }

    pub fn event(&self, id: &EventId) -> Option<&Event> {
        self.nodes.get(id).map(|node| &node.event)
    }

    /// Fails closed until all concurrent heads are explicitly resolved.
    pub fn current(&self) -> Result<&Revision> {
        ensure!(self.heads.len() == 1, "unresolved group conflict");
        Ok(&self.nodes[self.heads.first().expect("single head")].revision)
    }

    /// Supply the heads reviewed by the author. A merge must cover every known head.
    pub fn draft(
        &self,
        author: PublicKey,
        expected_heads: &BTreeSet<EventId>,
        roster: &Roster,
        created_at: Timestamp,
        epoch: Option<[u8; 32]>,
    ) -> Result<UnsignedEvent> {
        ensure!(expected_heads == &self.heads, "stale group heads");
        self.validate(author, expected_heads, roster, epoch)?;
        draft(
            author,
            &self.subject,
            roster,
            expected_heads,
            created_at,
            epoch,
        )
    }

    /// Returns false for a duplicate. Apply missing parents first and retry.
    pub fn apply(&mut self, event: Event) -> Result<bool> {
        let (subject, mut node) = parse(event)?;
        let rev = &mut node.revision;
        if self.nodes.contains_key(&rev.id) {
            return Ok(false);
        }
        ensure!(
            subject == self.subject && !rev.parents.is_empty(),
            "wrong group"
        );
        rev.depth = self.validate(node.event.pubkey, &rev.parents, &rev.roster, rev.epoch)?;
        for parent in &rev.parents {
            self.heads.remove(parent);
        }
        self.heads.insert(rev.id);
        self.epochs.extend(rev.epoch);
        self.nodes.insert(rev.id, node);
        Ok(true)
    }

    fn validate(
        &self,
        signer: PublicKey,
        parents: &BTreeSet<EventId>,
        roster: &Roster,
        epoch: Option<[u8; 32]>,
    ) -> Result<usize> {
        let mut depth = 0;
        for id in parents {
            let parent = &self
                .nodes
                .get(id)
                .ok_or_else(|| anyhow::anyhow!("missing group parent {id}"))?
                .revision;
            ensure!(
                parent.roster.admins.contains(&signer),
                "unauthorized group signer"
            );
            ensure!(
                parent.roster.owner == roster.owner,
                "group owner is permanent"
            );
            ensure!(
                parent.epoch.is_some() == epoch.is_some(),
                "cannot change group encryption mode"
            );
            depth = depth.max(parent.depth + 1);
        }
        // Only walk ancestry on a repeat. Siblings with the same digest still conflict.
        if epoch.is_some_and(|id| self.epochs.contains(&id)) {
            let mut pending = parents.clone();
            let mut seen = BTreeSet::new();
            while let Some(id) = pending.pop_first() {
                if seen.insert(id) {
                    let rev = &self.nodes[&id].revision;
                    ensure!(rev.epoch != epoch, "reused group epoch");
                    pending.extend(&rev.parents);
                }
            }
        }
        Ok(depth)
    }
}
