//! Signed identity continuity v1 claims. Signatures establish who signed.
//! Resolve issuer authority and current device eligibility separately.
use crate::{FACT_OP_KIND, FactEventDraft};
use anyhow::{Result, anyhow, bail, ensure};
use nostr_sdk::{
    Event, EventId,
    prelude::rand::{RngCore, rngs::OsRng},
};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IdentitySubject {
    pub id: Uuid,
    pub genesis: EventId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttestationIssuer {
    pub profile: IdentitySubject,
    pub add: EventId,
    pub acceptance: EventId,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityAttribute {
    Name(String),
    Device(EventId),
    NotDevice(EventId),
    MemberOf(IdentitySubject),
    SamePerson(IdentitySubject),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityStatement {
    Assert(IdentityAttribute),
    Dispute(EventId),
    Withdraw(EventId),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityAttestation {
    pub subject: IdentitySubject,
    pub statement: IdentityStatement,
    /// Unverified reference. Never treat a missing issuer proof as a key-only claim.
    pub issuer: Option<AttestationIssuer>,
}

impl IdentityAttestation {
    pub fn draft(&self) -> Result<FactEventDraft> {
        use IdentityAttribute::*;
        let mut tags = vec![vec![
            "i".into(),
            self.subject.id.to_string(),
            "subject".into(),
        ]];
        let op = match &self.statement {
            IdentityStatement::Assert(attribute) => {
                let mut tag = vec!["attribute".to_owned()];
                match attribute {
                    Name(name) => {
                        ensure!(has_text(name), "blank name");
                        tag.extend(["name".into(), name.clone()]);
                    }
                    Device(id) => tag.extend(["device".into(), id.to_hex()]),
                    NotDevice(id) => tag.extend(["not_device".into(), id.to_hex()]),
                    MemberOf(p) => {
                        tag.extend(["member_of".into(), p.id.to_string(), p.genesis.to_hex()])
                    }
                    SamePerson(p) => {
                        tag.extend(["same_person".into(), p.id.to_string(), p.genesis.to_hex()])
                    }
                }
                tags.push(tag);
                let mut nonce = [0; 16];
                OsRng.fill_bytes(&mut nonce);
                tags.push(vec![
                    "client_nonce".into(),
                    format!("{:032x}", u128::from_be_bytes(nonce)),
                ]);
                "assert"
            }
            IdentityStatement::Dispute(id) => {
                tags.push(vec![
                    "e".into(),
                    id.to_hex(),
                    String::new(),
                    "dispute".into(),
                ]);
                "dispute"
            }
            IdentityStatement::Withdraw(id) => {
                ensure!(self.issuer.is_none(), "issuer on withdrawal");
                tags.push(vec![
                    "e".into(),
                    id.to_hex(),
                    String::new(),
                    "replace".into(),
                ]);
                "withdraw"
            }
        };
        if let Some(i) = self.issuer {
            tags.push(vec![
                "issuer".into(),
                i.profile.id.to_string(),
                i.profile.genesis.to_hex(),
                i.add.to_hex(),
                i.acceptance.to_hex(),
            ]);
        }
        tags.extend([
            vec!["op".into(), op.into()],
            vec!["schema".into(), "1".into()],
            vec!["subject_genesis".into(), self.subject.genesis.to_hex()],
            vec!["type".into(), "identity_attestation".into()],
        ]);
        Ok(FactEventDraft {
            kind: FACT_OP_KIND,
            content: String::new(),
            tags,
        })
    }
}

fn has_text(value: &str) -> bool {
    value.chars().any(|c| !c.is_whitespace() && c != '\u{feff}')
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn event_id(raw: &str) -> Result<EventId> {
    ensure!(lower_hex(raw, 64), "expected lowercase event ID");
    Ok(EventId::from_hex(raw)?)
}

fn subject(raw: &str, genesis: &str) -> Result<IdentitySubject> {
    let id = Uuid::parse_str(raw)?;
    ensure!(id.to_string() == raw, "expected canonical UUID");
    Ok(IdentitySubject {
        id,
        genesis: event_id(genesis)?,
    })
}

/// Returns None for unknown schemas or attributes. Check raw fields before any normalization.
pub fn parse_identity_attestation(event: &Event) -> Result<Option<IdentityAttestation>> {
    ensure!(
        event.kind.as_u16() == FACT_OP_KIND
            && event.content.is_empty()
            && event.created_at.as_secs() < (1u64 << 53),
        "invalid attestation envelope"
    );
    event.verify()?;
    let mut fields = BTreeMap::new();
    let mut indexes = BTreeSet::new();
    for tag in event.tags.iter() {
        let (key, values) = tag
            .as_slice()
            .split_first()
            .ok_or_else(|| anyhow!("empty tag"))?;
        match (key.as_str(), values) {
            ("p" | "i", [index]) => {
                ensure!(
                    if key == "p" {
                        lower_hex(index, 64)
                    } else {
                        has_text(index)
                    },
                    "invalid index"
                );
                ensure!(indexes.insert((key, index)), "duplicate index");
            }
            _ => ensure!(
                fields.insert(key.as_str(), values).is_none(),
                "duplicate field"
            ),
        }
    }
    let mut take = |key: &str| fields.remove(key).ok_or_else(|| anyhow!("missing {key}"));
    ensure!(take("type")? == ["identity_attestation"], "wrong type");
    let [schema] = take("schema")? else {
        bail!("invalid schema")
    };
    if schema != "1" {
        return Ok(None);
    }
    let [id, marker] = take("i")? else {
        bail!("invalid subject")
    };
    ensure!(marker == "subject", "wrong subject marker");
    let [genesis] = take("subject_genesis")? else {
        bail!("invalid founding ID")
    };
    let subject_pair = subject(id, genesis)?;
    let [op] = take("op")? else {
        bail!("invalid op")
    };
    let statement = match op.as_str() {
        "assert" => {
            let [nonce] = take("client_nonce")? else {
                bail!("invalid nonce")
            };
            ensure!(lower_hex(nonce, 32), "invalid nonce");
            let (kind, args) = take("attribute")?
                .split_first()
                .ok_or_else(|| anyhow!("missing attribute"))?;
            let attr = match (kind.as_str(), args) {
                ("name", [name]) if has_text(name) => IdentityAttribute::Name(name.clone()),
                ("device", [id]) => IdentityAttribute::Device(event_id(id)?),
                ("not_device", [id]) => IdentityAttribute::NotDevice(event_id(id)?),
                ("member_of", [id, genesis]) => IdentityAttribute::MemberOf(subject(id, genesis)?),
                ("same_person", [id, genesis]) => {
                    IdentityAttribute::SamePerson(subject(id, genesis)?)
                }
                ("name" | "device" | "not_device" | "member_of" | "same_person", _) => {
                    bail!("invalid attribute")
                }
                _ => return Ok(None),
            };
            IdentityStatement::Assert(attr)
        }
        "dispute" | "withdraw" => {
            let [id, relay, marker] = take("e")? else {
                bail!("invalid link")
            };
            ensure!(relay.is_empty(), "unexpected relay");
            match (op.as_str(), marker.as_str()) {
                ("dispute", "dispute") => IdentityStatement::Dispute(event_id(id)?),
                ("withdraw", "replace") => IdentityStatement::Withdraw(event_id(id)?),
                _ => bail!("invalid link marker"),
            }
        }
        _ => bail!("unknown operation"),
    };
    let issuer = match fields.remove("issuer") {
        None => None,
        Some([id, genesis, add, acceptance]) if op != "withdraw" => Some(AttestationIssuer {
            profile: subject(id, genesis)?,
            add: event_id(add)?,
            acceptance: event_id(acceptance)?,
        }),
        _ => bail!("invalid issuer"),
    };
    ensure!(fields.is_empty(), "unexpected field");
    Ok(Some(IdentityAttestation {
        subject: subject_pair,
        statement,
        issuer,
    }))
}

#[derive(Debug)]
pub struct IdentityClaim<'a> {
    pub event: &'a Event,
    pub attribute: IdentityAttribute,
    pub issuer: Option<AttestationIssuer>,
    pub disputes: Vec<(&'a Event, Option<AttestationIssuer>)>,
    pub withdrawn: bool,
}

#[derive(Debug, Default)]
pub struct IdentityClaims<'a> {
    pub claims: BTreeMap<EventId, IdentityClaim<'a>>,
    pub pending: Vec<&'a Event>,
    pub invalid_links: Vec<&'a Event>,
}

/// Project a pinned subject from saved and incoming evidence. Retain pending links across updates.
pub fn project_identity_attestations<'a>(
    profile: IdentitySubject,
    events: impl IntoIterator<Item = &'a Event>,
) -> Result<IdentityClaims<'a>> {
    let mut result = IdentityClaims::default();
    let mut seen = BTreeSet::new();
    let mut links = Vec::new();
    for event in events {
        let Some(parsed) = parse_identity_attestation(event)? else {
            continue;
        };
        ensure!(parsed.subject == profile, "different subject");
        if !seen.insert(event.id) {
            continue;
        }
        match parsed.statement {
            IdentityStatement::Assert(attribute) => {
                result.claims.insert(
                    event.id,
                    IdentityClaim {
                        event,
                        attribute,
                        issuer: parsed.issuer,
                        disputes: Vec::new(),
                        withdrawn: false,
                    },
                );
            }
            IdentityStatement::Dispute(target) => links.push((event, target, false, parsed.issuer)),
            IdentityStatement::Withdraw(target) => links.push((event, target, true, None)),
        }
    }
    for (event, target, withdraw, issuer) in links {
        match result.claims.get_mut(&target) {
            Some(claim) if !withdraw => claim.disputes.push((event, issuer)),
            Some(claim) if claim.event.pubkey == event.pubkey => claim.withdrawn = true,
            Some(_) => result.invalid_links.push(event),
            None if seen.contains(&target) => result.invalid_links.push(event),
            None => result.pending.push(event),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr_sdk::{EventBuilder, Keys, Kind};

    fn sign(draft: FactEventDraft, keys: &Keys) -> Event {
        EventBuilder::new(Kind::from(draft.kind), draft.content)
            .tags(crate::raw_to_tags(draft.tags).unwrap())
            .sign_with_keys(keys)
            .unwrap()
    }

    #[test]
    fn only_the_referenced_report_is_withdrawn() {
        let keys = Keys::generate();
        let profile = IdentitySubject {
            id: Uuid::new_v4(),
            genesis: EventId::from_byte_array([3; 32]),
        };
        let report = IdentityAttestation {
            subject: profile,
            statement: IdentityStatement::Assert(IdentityAttribute::NotDevice(profile.genesis)),
            issuer: None,
        };
        let a = sign(report.draft().unwrap(), &keys);
        let b = sign(report.draft().unwrap(), &keys);
        assert_ne!(a.id, b.id);
        assert_eq!(
            parse_identity_attestation(&a).unwrap(),
            Some(report.clone())
        );
        let undo = IdentityAttestation {
            statement: IdentityStatement::Withdraw(a.id),
            ..report
        };
        let withdrawal = sign(undo.draft().unwrap(), &keys);
        let projection = project_identity_attestations(profile, [&withdrawal, &a, &b]).unwrap();
        assert!(projection.claims[&a.id].withdrawn);
        assert!(!projection.claims[&b.id].withdrawn);
        for extra in [
            vec!["op", "assert"],
            vec!["extra"],
            vec!["issuer", "bad"],
            vec!["e", "bad", "", "replace"],
        ] {
            let mut draft = report.draft().unwrap();
            draft
                .tags
                .push(extra.into_iter().map(String::from).collect());
            assert!(parse_identity_attestation(&sign(draft, &keys)).is_err());
        }
        let mut tampered = b;
        tampered.id = a.id;
        assert!(parse_identity_attestation(&tampered).is_err());
    }
}
