use std::collections::BTreeSet;

use anyhow::Result;
use nostr::{Keys, Tag, Timestamp};
use nostr_groups::{Group, Roster, genesis_draft};

fn team(a: &Keys, b: &Keys) -> Roster {
    let admins = BTreeSet::from([a.public_key(), b.public_key()]);
    Roster {
        members: admins.clone(),
        admins,
        owner: None,
    }
}

fn start(founder: &Keys, roster: &Roster, epoch: Option<[u8; 32]>) -> Result<Group> {
    let event = genesis_draft(founder.public_key(), roster, Timestamp::now(), epoch)?
        .sign_with_keys(founder)?;
    let id = event.id;
    Group::new(event, id)
}

#[test]
fn ownerless_peers_remove_the_founder_and_reject_self_promotion() -> Result<()> {
    let (a, b) = (Keys::generate(), Keys::generate());
    let roster = team(&a, &b);
    let mut group = start(&a, &roster, None)?;
    let parents = group.heads().clone();
    let remaining = team(&b, &b);
    let change = group
        .draft(
            b.public_key(),
            &parents,
            &remaining,
            Timestamp::from(1),
            None,
        )?
        .sign_with_keys(&b)?;
    group.apply(change)?;
    assert_eq!(group.current()?.roster, remaining);
    assert!(
        group
            .draft(b.public_key(), &parents, &roster, Timestamp::now(), None)
            .is_err()
    );
    let mut forged = group.draft(
        b.public_key(),
        group.heads(),
        &roster,
        Timestamp::now(),
        None,
    )?;
    forged.pubkey = a.public_key();
    assert!(group.apply(forged.sign_with_keys(&a)?).is_err());
    assert!(
        group
            .draft(
                b.public_key(),
                group.heads(),
                &roster,
                Timestamp::now(),
                Some([7; 32])
            )
            .is_err()
    );
    Ok(())
}

#[test]
fn founder_pin_roles_and_protected_owner_are_enforced() -> Result<()> {
    let (a, b) = (Keys::generate(), Keys::generate());
    let mut roster = team(&a, &b);
    roster.owner = Some(a.public_key());
    assert!(start(&b, &roster, None).is_err());
    let g = start(&a, &roster, None)?;
    let other = start(&a, &roster, None)?;
    assert!(Group::new(g.event(&g.id()).unwrap().clone(), other.id()).is_err());
    roster.owner = None;
    assert!(
        g.draft(b.public_key(), g.heads(), &roster, Timestamp::now(), None)
            .is_err()
    );
    roster.members.remove(&a.public_key());
    assert!(start(&b, &roster, None).is_err());
    roster.admins.clear();
    assert!(start(&a, &roster, None).is_err());
    Ok(())
}

#[test]
fn reject_tampering_ambiguous_tags_missing_parents_and_foreign_updates() -> Result<()> {
    let (a, b) = (Keys::generate(), Keys::generate());
    let roster = team(&a, &b);
    let mut g = start(&a, &roster, None)?;
    let other = start(&a, &roster, None)?;
    let update = g.draft(a.public_key(), g.heads(), &roster, Timestamp::now(), None)?;
    let mut forged = update.clone().sign_with_keys(&a)?;
    forged.pubkey = b.public_key();
    assert!(g.apply(forged).is_err());
    for tag in [
        Tag::parse(["admin", &a.public_key().to_hex()])?,
        Tag::parse(["owner"])?,
        Tag::parse(["type", "other"])?,
    ] {
        let mut bad = update.clone();
        bad.tags.push(tag);
        assert!(g.apply(bad.sign_with_keys(&a)?).is_err());
    }
    let foreign = other.draft(
        a.public_key(),
        other.heads(),
        &roster,
        Timestamp::now(),
        None,
    )?;
    assert!(g.apply(foreign.sign_with_keys(&a)?).is_err());
    assert_eq!(g.current()?.id, g.id());
    Ok(())
}

#[test]
fn concurrent_removal_requires_a_common_admin_and_a_fresh_key() -> Result<()> {
    let (a, b) = (Keys::generate(), Keys::generate());
    let roster = team(&a, &b);
    let mut g = start(&a, &roster, Some([1; 32]))?;
    let remaining = team(&a, &a);
    let left = g
        .draft(
            a.public_key(),
            g.heads(),
            &remaining,
            Timestamp::from(10),
            Some([2; 32]),
        )?
        .sign_with_keys(&a)?;
    let right = g
        .draft(
            b.public_key(),
            g.heads(),
            &roster,
            Timestamp::from(990),
            Some([3; 32]),
        )?
        .sign_with_keys(&b)?;
    g.apply(left)?;
    g.apply(right)?;
    assert!(g.current().is_err());
    for epoch in [None, Some([1; 32]), Some([2; 32]), Some([3; 32])] {
        assert!(
            g.draft(
                a.public_key(),
                g.heads(),
                &remaining,
                Timestamp::now(),
                epoch
            )
            .is_err()
        );
    }
    let merged = g.draft(
        a.public_key(),
        g.heads(),
        &remaining,
        Timestamp::from(11),
        Some([4; 32]),
    )?;
    let mut bad = merged.clone();
    bad.pubkey = b.public_key();
    assert!(g.apply(bad.sign_with_keys(&b)?).is_err());
    g.apply(merged.sign_with_keys(&a)?)?;
    assert_eq!(g.current()?.roster, remaining);
    Ok(())
}

#[cfg(feature = "sharing")]
#[tokio::test]
async fn stale_grants_cannot_be_used_after_removal() -> Result<()> {
    use nostr_groups::{EpochKey, open_delivery, wrap_delivery};
    let (a, b) = (Keys::generate(), Keys::generate());
    let key = EpochKey::generate()?;
    let mut g = start(&a, &team(&a, &b), Some(key.id()))?;
    let wrap = wrap_delivery(&g, &a, b.public_key(), Some(&key), None).await?;
    let gift = open_delivery(&b, &wrap).await?;
    let first = key.seal(&g, "repo", b"secret")?;
    assert_ne!(first, key.seal(&g, "repo", b"secret")?);
    assert_eq!(gift.key_for(&g)?.open(&g, "repo", &first)?, b"secret");
    let next = EpochKey::generate()?;
    let removal = g
        .draft(
            a.public_key(),
            g.heads(),
            &team(&a, &a),
            Timestamp::now(),
            Some(next.id()),
        )?
        .sign_with_keys(&a)?;
    g.apply(removal)?;
    assert!(gift.key_for(&g).is_err());
    assert!(key.seal(&g, "repo", b"after").is_err());
    assert!(
        wrap_delivery(&g, &a, b.public_key(), Some(&next), None)
            .await
            .is_err()
    );
    let old = wrap_delivery(&g, &a, a.public_key(), None, Some(g.id())).await?;
    assert_eq!(open_delivery(&a, &old).await?.event().id, g.id());
    Ok(())
}
