use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use anyhow::{Result, anyhow, ensure};
use nostr::{
    Event, EventBuilder, EventId, JsonUtil, Kind, NostrSigner, PublicKey, Tag, Timestamp,
    UnsignedEvent, nips::nip59,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::{FACT_OP, Group, MAX_SAFE_INTEGER};

/// Group read key. Avoid logging or serializing it outside a private channel.
pub struct EpochKey(Zeroizing<[u8; 32]>);

impl EpochKey {
    pub fn generate() -> Result<Self> {
        let mut bytes = Zeroizing::new([0; 32]);
        getrandom::fill(bytes.as_mut()).map_err(|_| anyhow!("randomness unavailable"))?;
        Ok(Self(bytes))
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    pub fn id(&self) -> [u8; 32] {
        Sha256::digest(self.as_bytes()).into()
    }

    fn aad(&self, group: &Group, resource: &str) -> Result<Vec<u8>> {
        let head = group.current()?;
        ensure!(head.epoch == Some(self.id()), "wrong group epoch");
        ensure!(
            !resource.is_empty() && resource.bytes().all(|b| b.is_ascii_graphic()),
            "invalid resource"
        );
        Ok(serde_json::to_vec(&(
            "nostr-groups/v1",
            group.id(),
            head.id,
            resource,
        ))?)
    }

    /// The resource should include the application, publisher and object identifier.
    /// Authenticate the publisher separately. Any reader can create a valid ciphertext.
    pub fn seal(&self, group: &Group, resource: &str, plaintext: &[u8]) -> Result<Vec<u8>> {
        let aad = self.aad(group, resource)?;
        let cipher = Aes256Gcm::new(self.as_bytes().into());
        let mut nonce = [0; 12];
        getrandom::fill(&mut nonce).map_err(|_| anyhow!("randomness unavailable"))?;
        let encrypted = cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow!("group encryption failed"))?;
        Ok([nonce.as_slice(), &encrypted].concat())
    }

    pub fn open(&self, group: &Group, resource: &str, ciphertext: &[u8]) -> Result<Vec<u8>> {
        let aad = self.aad(group, resource)?;
        let (nonce, msg) = ciphertext
            .split_first_chunk::<12>()
            .ok_or_else(|| anyhow!("short ciphertext"))?;
        let cipher = Aes256Gcm::new(self.as_bytes().into());
        cipher
            .decrypt(nonce.into(), Payload { msg, aad: &aad })
            .map_err(|_| anyhow!("group decryption failed"))
    }
}

#[derive(Serialize, Deserialize)]
struct PayloadBody {
    event: Event,
    key: Option<String>,
}

fn delivery_tags(recipient: PublicKey, genesis: EventId) -> Result<Vec<Tag>> {
    Ok(vec![
        Tag::parse(["i", &genesis.to_hex(), "subject"])?,
        Tag::parse(["type", "group_delivery_v1"])?,
        Tag::public_key(recipient),
    ])
}

/// Send a signed revision to a current member. Only the current head can carry a key.
/// An earlier revision can be sent without its key to fill a gap in the receiver's history.
pub async fn wrap_delivery<S: NostrSigner>(
    group: &Group,
    signer: &S,
    recipient: PublicKey,
    key: Option<&EpochKey>,
    revision: Option<EventId>,
) -> Result<Event> {
    let sender = signer.get_public_key().await?;
    let head = group.current()?;
    ensure!(
        head.roster.admins.contains(&sender) && head.roster.members.contains(&recipient),
        "unauthorized group delivery"
    );
    let event = group
        .event(&revision.unwrap_or(head.id))
        .ok_or_else(|| anyhow!("unknown group revision"))?;
    if let Some(key) = key {
        ensure!(
            event.id == head.id && head.epoch == Some(key.id()),
            "wrong group epoch"
        );
    }
    let body = PayloadBody {
        event: event.clone(),
        key: key.map(|k| hex::encode(k.as_bytes())),
    };
    let mut rumor = UnsignedEvent::new(
        sender,
        Timestamp::now(),
        FACT_OP,
        delivery_tags(recipient, group.id())?,
        serde_json::to_string(&body)?,
    );
    rumor.ensure_id();
    ensure!(rumor.as_json().len() <= 40000, "group delivery too large");
    let unsigned = nip59::make_seal(signer, &recipient, rumor)
        .await?
        .build(sender);
    let sealed_content = unsigned.content.clone();
    let seal = unsigned.sign(signer).await?;
    seal.verify()?;
    ensure!(
        seal.pubkey == sender
            && seal.kind == Kind::Seal
            && seal.tags.is_empty()
            && seal.content == sealed_content,
        "invalid signed seal"
    );
    Ok(EventBuilder::gift_wrap_from_seal(&recipient, &seal, [])?)
}

/// Authenticated transport. The enclosed revision still needs to pass Group::apply.
pub struct Delivery {
    genesis: EventId,
    sender: PublicKey,
    recipient: PublicKey,
    event: Event,
    key: Option<EpochKey>,
}

impl Delivery {
    pub fn genesis(&self) -> EventId {
        self.genesis
    }
    pub fn sender(&self) -> PublicKey {
        self.sender
    }
    pub fn event(&self) -> &Event {
        &self.event
    }

    /// Bind the grant to the authenticated head, sender and recipient before releasing a key.
    pub fn key_for(&self, group: &Group) -> Result<&EpochKey> {
        let key = self
            .key
            .as_ref()
            .ok_or_else(|| anyhow!("missing group grant"))?;
        let head = group.current()?;
        ensure!(
            group.id() == self.genesis
                && head.id == self.event.id
                && head.epoch == Some(key.id())
                && head.roster.admins.contains(&self.sender)
                && head.roster.members.contains(&self.recipient),
            "invalid group grant"
        );
        Ok(key)
    }
}

/// Verify both NIP-59 envelopes before trusting any sender or processing the enclosed event.
pub async fn open_delivery<S: NostrSigner>(signer: &S, wrap: &Event) -> Result<Delivery> {
    let recipient = signer.get_public_key().await?;
    ensure!(
        wrap.kind == Kind::GiftWrap
            && wrap.content.len() <= 100000
            && wrap.created_at.as_secs() <= MAX_SAFE_INTEGER
            && wrap.tags.as_slice() == [Tag::public_key(recipient)],
        "invalid group delivery"
    );
    wrap.verify()?;
    let seal = Event::from_json(signer.nip44_decrypt(&wrap.pubkey, &wrap.content).await?)?;
    ensure!(
        seal.kind == Kind::Seal
            && seal.tags.is_empty()
            && seal.content.len() <= 100000
            && seal.created_at.as_secs() <= MAX_SAFE_INTEGER,
        "invalid seal"
    );
    seal.verify()?;
    let plaintext = Zeroizing::new(signer.nip44_decrypt(&seal.pubkey, &seal.content).await?);
    let rumor = UnsignedEvent::from_json(plaintext.as_bytes())?;
    let genesis = EventId::from_hex(
        rumor
            .tags
            .first()
            .and_then(|tag| tag.content())
            .unwrap_or_default(),
    )?;
    ensure!(
        rumor.id.is_some()
            && rumor.created_at.as_secs() <= MAX_SAFE_INTEGER
            && rumor.kind == FACT_OP
            && rumor.pubkey == seal.pubkey
            && rumor.tags.as_slice() == delivery_tags(recipient, genesis)?,
        "invalid group rumor"
    );
    rumor.verify_id()?;
    let body: PayloadBody = serde_json::from_str(&rumor.content)?;
    ensure!(
        body.event.kind == FACT_OP && body.event.created_at.as_secs() <= MAX_SAFE_INTEGER,
        "wrong revision kind"
    );
    body.event.verify()?;
    let key = body
        .key
        .map(|value| {
            let mut bytes = [0; 32];
            hex::decode_to_slice(Zeroizing::new(value).as_bytes(), &mut bytes)?;
            Ok::<_, hex::FromHexError>(EpochKey::from_bytes(bytes))
        })
        .transpose()?;
    Ok(Delivery {
        genesis,
        sender: seal.pubkey,
        recipient,
        event: body.event,
        key,
    })
}
