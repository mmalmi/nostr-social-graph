use nostr::{Event, Keys};
use nostr_groups::Group;
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../fixtures/groups.json")).unwrap()
}

fn event(name: &str) -> Event {
    serde_json::from_value(fixture()[name].take()).unwrap()
}

fn genesis() -> Group {
    let first = event("genesis");
    let id = first.id;
    Group::new(first, id).unwrap()
}

fn keys(n: u8) -> Keys {
    Keys::parse(&hex::encode([n; 32])).unwrap()
}

#[test]
fn signed_typescript_history_converges_only_after_explicit_merge() {
    for order in [["left", "right"], ["right", "left"]] {
        let mut group = genesis();
        assert!(group.apply(event("merge")).is_err());
        assert!(group.apply(event(order[0])).unwrap());
        assert!(!group.apply(event(order[0])).unwrap());
        assert!(group.apply(event(order[1])).unwrap());
        assert!(group.current().is_err());
        assert!(group.apply(event("merge")).unwrap());
        let head = group.current().unwrap();
        assert_eq!(head.depth, 2);
        assert_eq!(head.id, event("merge").id);
        assert_eq!(head.roster.owner, Some(keys(1).public_key()));
        assert!(!head.roster.members.contains(&keys(3).public_key()));
        assert!(head.roster.members.contains(&keys(4).public_key()));
    }
}

#[cfg(feature = "sharing")]
#[tokio::test]
async fn typescript_gift_wrap_and_resource() -> anyhow::Result<()> {
    use nostr_groups::{EpochKey, open_delivery, wrap_delivery};
    let mut group = genesis();
    let data = fixture();
    let receiver = keys(4);
    let gift = open_delivery(&receiver, &event("tsWrap")).await?;
    assert_eq!(gift.genesis(), group.id());
    assert_eq!(gift.sender(), keys(1).public_key());
    assert!(gift.key_for(&group).is_err());
    group.apply(event("right"))?;
    group.apply(event("left"))?;
    group.apply(gift.event().clone())?;
    let key = gift.key_for(&group)?;
    let ciphertext = hex::decode(data["tsCiphertext"].as_str().unwrap())?;
    let resource = data["resource"].as_str().unwrap();
    assert_eq!(key.open(&group, resource, &ciphertext)?, b"from TypeScript");
    assert!(key.open(&group, "elsewhere", &ciphertext).is_err());
    assert!(
        EpochKey::generate()?
            .open(&group, resource, &ciphertext)
            .is_err()
    );
    assert!(
        wrap_delivery(&group, &keys(2), keys(3).public_key(), Some(key), None)
            .await
            .is_err()
    );
    assert!(
        wrap_delivery(
            &group,
            &keys(2),
            receiver.public_key(),
            Some(key),
            Some(group.id())
        )
        .await
        .is_err()
    );
    let rust_wrap = wrap_delivery(&group, &keys(2), receiver.public_key(), Some(key), None).await?;
    let opened = open_delivery(&receiver, &rust_wrap).await?;
    assert_eq!(opened.key_for(&group)?.as_bytes(), &[13; 32]);
    assert!(open_delivery(&keys(3), &rust_wrap).await.is_err());
    let mut tampered = rust_wrap.clone();
    tampered.content.push('a');
    assert!(open_delivery(&receiver, &tampered).await.is_err());
    let mut corrupted = key.seal(&group, resource, b"tamper test")?;
    corrupted[0] ^= 1;
    assert!(key.open(&group, resource, &corrupted).is_err());
    Ok(())
}
