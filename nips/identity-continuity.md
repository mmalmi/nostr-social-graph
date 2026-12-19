# Identity across devices and key changes

*Draft v1 · optional extension to [Fact Events](./fact-events.md)*

Bea can save Alice as a contact before Alice has a key. Later, Bea can
sign the [claim](./fact-events.md?anchor=tags) “Alice controls this public key.”
The ID Bea uses for Alice can stay the same across key changes.

## What survives a key change?

A random UUID can identify a person, organization or other entity.
Anyone can sign [claims](./fact-events.md?anchor=subject-and-content) about that
UUID. Claims can conflict. Show which key signed each claim and let
readers decide which to trust. Claims alone grant no rights.

Keep a contact's private UUID separate from shared IDs. A contact can
link to several UUIDs. Reuse a UUID only to link records deliberately.
Never derive UUIDs from npubs. That would expose links even after unlinking.

### When do you need a roster?

Anyone can make claims about Alice without a device list. To manage
her devices, Alice can use a **roster** that lists keys and permissions.
Her devices sign changes to the list.

A **profile** pairs a UUID with a specific roster. Use the UUID to find
the roster. Bea can follow that profile across key changes or keep
[following one key](https://github.com/nostr-protocol/nips/blob/master/02.md).
Social keys are optional.

### Starting with one Nostr key

A roster starts with a signed `add_key` event with no parents. Its event
ID is the **original root ID**. Anyone can sign a different starting
event for the same UUID and backdate it. Never select a root by date.

Before linking or following a profile, check its UUID and original root
ID against a trusted source, such as a saved invitation. Save both IDs
and **continuity v1** together, including in invitations and backups.
Only explicit [social recovery](./identity-continuity.md?anchor=when-no-admin-can-act) can change the
active root. Both saved IDs stay the same. Leave decisions pending if
evidence or version support is missing.

Keep unrelated profiles separate. Names and [linked npubs](./identity-continuity.md?anchor=social-links-and-recovery)
never convert [key follows](../guides/nostr-compatibility.md).
See the [in-memory graph](../guides/attested-identity-graph.md).

## Devices attest to each other

A **device key** (`app`) identifies one app installation or browser profile.
Losing a phone can expose several. Use [Nostr Identity](./fact-events.md?anchor=nostr-identity)
kind `7368`. An **enrollment ID** is the event ID of an `add_key` or
explicitly accepted [recovery request](./identity-continuity.md?anchor=when-no-admin-can-act).
A **head** is a verified operation without a verified child.

1. **Start a roster.** A device signs the root `add_key` for its own
   `app` key with `admin`. This permission applies only to this roster.
2. **Pair.** Authenticate the channel and verify both IDs and the new key.
   An active admin signs `add_key` for it with `app`, minimum rights and
   reviewed heads as parents. The device checks terms and signs
   `nostr_identity_key_acceptance`.
3. **Verify.** Match signer, UUID, purpose and `roster_op_id` to this
   active enrollment. Keep all matches. One suffices unless [withdrawn](./identity-continuity.md?anchor=when-a-key-withdraws-consent).
   Ignore other enrollments' acceptances regardless of date.
4. **Replace.** Enroll and independently check a successor before retiring
   the last admin. Even the key that signed the root can retire.

**Can a claim enroll my device?** No. Until the device accepts its exact
enrollment, exclude it from rights, membership and profile lookups.
Only the original root enrollment can skip acceptance.

When linking a profile, check both IDs, the active root, the presenting
device's enrollment and the heads, for example by QR code. Show
**Unverified** until then.
Save proofs and explicitly confirmed enrollments as a private **checkpoint**.
Pairing, sync, dates and votes cannot advance it.

### Who can change the roster?

Check the signer's active enrollment at the operation's parents.

| Operation | Required authority |
| --- | --- |
| `add_key` | Admin. Never overwrite a live enrollment. |
| `tombstone_key` | Admin or the active key retiring itself. |
| `set_key_capabilities` | Admin. Keep or reduce rights. [Merges](./identity-continuity.md?anchor=conflicting-histories) have stricter rules. |
| `rotate_secret_epoch`, `repair_secret_wraps` | Admin with `decrypt_secret_epochs`. Wrap only for active keys with `receive_secret_wraps`. |

Increasing rights requires fresh enrollment and acceptance. Grant `admin`
explicitly. None of `write`, `attest` or `recover` suffices. A stolen key
with `admin` can remove the original device or sign both sides of an enrollment.
Requiring two signatures would strand a user who lost one of two devices.

Pre-enroll an offline `recovery` key with `admin` and its own acceptance.
Another admin can remove it. Back up content keys separately.

### Can another device vouch for mine?

Alice pairs a laptop through her phone. Any active `app` device in her
profile can check the laptop independently. Pairing never waits for checks.

1. On a tablet, offer **Verify laptop**. Show rights. Compare codes or
   scan the laptop's QR code directly. After user confirmation sign a [`device` claim](./identity-continuity.md?anchor=people-attest-to-attributes)
   for the exact laptop add. Bind the tablet's add and acceptance with
   [`issuer`](./identity-continuity.md?anchor=who-actually-vouched). Keep checks private by default.
2. [Resolve phone removal](./identity-continuity.md?anchor=conflicting-histories) without the laptop.
   The check can preserve that exact laptop enrollment. Both devices
   must remain active and undisputed. The checkpoint or signed resource
   policy must directly confirm the tablet. It needs no admin rights.
3. Recheck both enrollments and proof on every change. Late proof can
   lift local holds. Losing the sole proof restores them. Shared grants
   need signed resource decisions.

Never chain checks or count them as votes. They cannot justify removal
or override removals, withdrawals, disputes or excluded forks. Two devices
added by a thief cannot clear each other.

### Roster changes and snapshots

Devices sign changes. [Groups](./identity-continuity.md?anchor=what-changes-in-groups) sign full lists.
Both need the full recipient list before rotating secrets.

- Link the preceding operation with `prev`, or every reviewed head at
  merge. Accept older writers' extra ancestor links after verification.
- Replay parents to the accepted root. Verify IDs, signatures, UUIDs,
  links and each signer's exact enrollment, acceptance and rights at
  those parents. Reject cycles and unrelated roots. The [generic projector](../ts/src/identityGraph.ts)
  groups by UUID and orders by claimed time. Neither proves continuity.
- Record each add's approving enrollment separately from history links.
- Fetch missing operations and acceptances. Keep gaps pending and listen.
  Silence, older heads and [snapshots](./fact-events.md?anchor=snapshots) cannot
  erase verified changes. Snapshots locate heads. Require proofs and
  reuse caches only at those exact verified heads.
- Keep signed history on paired devices. Contact cards should let the
  original audience request proofs lost by relays.

## Remove from identity

Loss, theft and retirement share one action, **Remove from identity**,
one status, **Removed**, and the same authorization. Keep reasons private by default.

### Record the change

For `tombstone_key`, resolve `target_pubkey` at its parents to the last
unambiguous add, even if retired. Save add ID, acceptance and removal
proof. Never guess or affect a later enrollment.

- **Retirement.** Verify replacement enrollment and acceptance. Sign
  your tombstone linking reviewed heads. Only your key retires. Contacts
  can follow without rechecking. Retired keys can still sign forks.
  Before erasure check data recovery and other accounts' dependencies.
- **Forced removal.** Independently verify the surviving admin. Show all
  devices the target approved, even indirectly through retired keys.
  Immediately suspend unchecked devices and default to removing them.
  Chain selected tombstones before the target's. If review stalls, stop
  local use and withhold new grants.
- **Later theft report.** An unaffected admin can repeat a retired key's
  tombstone and review approvals. If it rejoined, trace the old enrollment
  by ID and explicitly remove affected live enrollments.

### When the replacement removes its approver

If a laptop removes or demotes its enrolling phone, locally pause both
and dependent grants unless you independently checked the laptop or an
intervening device. Trace approvals through retired keys. Forced removal
holds unchecked descendants until each directly confirmed device.
An [independent check](./identity-continuity.md?anchor=can-another-device-vouch-for-mine) can spare one
eligible enrollment.

Show the dispute. Directly verify the person's chosen enrollments and
heads. Save that checkpoint and follow it privately. Replays and old-branch updates by
removed keys cannot undo this checkpoint. It cannot revive keys or
change shared rosters or grants.

### Can two admins outvote a third?

No. Say you verified A, B and C. Stolen A removes B and C. Both can
object by removing the same A enrollment from their last authorized heads.

Show both objections. Count each independently checked pre-dispute admin
once per target, regardless of who enrolled it. Exclude retired,
withdrawn and unchecked keys. Endorsements add nothing.

[Majorities can conflict](../ts/tests/identityRemoval.test.ts).
A and B can remove C while A and C remove B. Counts guide direct checks
only. If all are contested, try an unaffected backup admin, then
[social recovery](./identity-continuity.md?anchor=when-no-admin-can-act).

### What if two of my three devices are stolen?

An undisputed remaining admin can remove both, review their approvals
and rotate exposed secrets. A late counter-removal can still trigger
a dispute. If no admin can act, [start a new roster](./identity-continuity.md?anchor=when-no-admin-can-act)
for the same profile.

After checking with you, Bea can sign a `not_device` report for each
lost enrollment without naming a successor. Default to private delivery.
Bea can also withdraw her claims. Withdrawal alone says nothing about
theft. Ruling out two devices cannot prove who holds the third.

### Conflicting histories

Verify operations at their parents. Recheck everything on late branches.
Retain excluded evidence. Never break ties by arrival, event ID, date
or private checkpoint.

1. **Mutual removals.** Mark any concurrent removal or demotion cycle
   and dependent changes **Contested**, even after saving a removal.
   Pause affected rights.
2. **Forced removal.** Keep the removed signer's operations only in
   the history leading to **every** valid removal of that enrollment
   by another admin. Self-retirement cannot save excluded branches. Discard dependent
   changes too. They cannot block merges. Hold paths whose removal
   depends on disputed evidence.
3. **Self-retirement alone.** Keep only the signer's operations leading to
   retirement. Across conflicting retirements keep common approvals,
   hold disputed dependents and preserve survivors' independent changes.
4. **Other forks.** Keep all removals. For shared enrollments keep only
   rights present on every branch. Quarantine adds missing from any
   branch and their dependents, even if locally checked. Leave ambiguous
   targets pending. Conflicting adds for one key never overwrite each other.
5. **Merge.** Require the same undisputed active admin enrollment in
   common history and every surviving head. It signs `set_key_capabilities`
   for itself with unchanged surviving rights, linking all reconciled
   heads. Recheck history, excluding both sides of disputed removals.
   Never add rights or revive keys. Use [fresh enrollments](./identity-continuity.md?anchor=reapproval-and-withdrawal).

### Reapproval and withdrawal

First retire or remove any live enrollment. Quarantined adds need no
tombstone. After all relevant removals, require a fresh add by an
unaffected admin and fresh acceptance. Prefer a new key after exposure.
Check directly if you distrust the admin. Without one, try an enrolled
backup or [social recovery](./identity-continuity.md?anchor=when-no-admin-can-act).

### When a key withdraws consent

To withdraw its acceptance, a key signs Drive kind `7368` with empty
content, profile UUID subject and these fields.

- `type=nostr_identity_key_revocation`, `schema=1`, `client_nonce`
- `key_pubkey` equal to signer, `revoked_at` equal to `created_at`
- One `purpose` (`app` or `profile`) and one
  `["e", "<acceptance-id>", "", "replace"]`

Match signer, profile, purpose and pinned add. Leave ambiguity pending.
Withdrawing any listed purpose permanently retires the whole enrollment,
including older multi-purpose acceptances. Reacceptance cannot revive it.

Suspend admin and recovery keys immediately. Withdrawal alone cannot
show which approvals came first. Hold direct and indirect dependents
unless their adds already appear under a verified head signed by an
unaffected surviving admin. Require a tombstone from such an admin.

### What changes in groups?

Admins sign full [group revisions](./fact-events.md?anchor=signed-roster).
Merge forks before granting access. For profile grants, check approvals
against a signed private resource policy recording group revision, profile
heads, enrollment IDs, pubkeys and decisions. Private checks can prompt
a pause or signed update.

Stop delivery to revoked or contested devices and unchecked dependents
of blocked keys, including automatic admissions. Exclude them in one revision,
rotate exposed keys before publishing and preserve unrelated grants.
Returns require current eligibility and explicit resource approval.
Rotation cannot recall data already read.

### Social links and recovery

For discovery, enroll an npub with `profile`, no capabilities and its
own acceptance. An admin can unlink it, optionally citing `compromised`.
The key can withdraw. Warn only for this profile. Votes cannot invalidate
an npub globally.

Verify other profiles before inviting them. Unlinking preserves grants
and separate recovery authority. Revoke exposed recovery keys explicitly
and rotate affected secrets.

### Dates and historical events

Show membership by revision. **Removal first seen** records the viewer's
first verified removal, blank if unknown. [`created_at`](https://github.com/nostr-protocol/nips/blob/master/01.md)
can be backdated.

- [NIP-03](https://github.com/nostr-protocol/nips/blob/master/03.md)
  timestamps the event ID, excluding the signature. [Proposed v2](https://github.com/nostr-protocol/nips/pull/2569)
  includes it, potentially proving signed bytes existed by a block.
  Neither proves signing time, key control or roster order.
- A privately checkpointed immutable [Hashtree index](https://github.com/mmalmi/hashtree/tree/master/rust/crates/hashtree-nostr)
  root saved independently before compromise can prove inclusion.
  Verify the full signed event under `by-id`. New indexes can include
  backdated events. Absence proves nothing.

Both are optional. Keep past events and proofs private. Backdating
cannot restore removed or quarantined keys' trust. Verify late enrollments
normally and honor valid withdrawals in any order.

## People attest to attributes

Bea can record “I know this person as Alice” with an [ordinary fact](./fact-events.md?anchor=uuid-entity)
about Alice's UUID. To refer to a specific roster, use the
`identity_attestation` format below. Check the UUID and the roster's
original root ID (`subject_genesis`) together.

Verify the ID and signature of a kind `7368` event with empty content.
Use lowercase hyphenated UUIDs and 64 lowercase hex digits for IDs and
pubkeys. Signing fields omitted here.

```json
{
  "kind": 7368,
  "content": "",
  "tags": [
    ["i", "6b7f5df4-1d2d-43a7-9b87-873e41a2d99a", "subject"],
    ["attribute", "name", "Alice"],
    ["client_nonce", "9303f36039ce54fca83daf00ed00c614"],
    ["op", "assert"],
    ["schema", "1"],
    ["subject_genesis", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    ["type", "identity_attestation"]
  ]
}
```

Require one subject as shown and one two-field tag each for
`type` (`identity_attestation`), `schema` (`1`), `subject_genesis` and `op`.

| Operation | Exactly one of each extra tag | Effect |
| --- | --- | --- |
| `assert` | `attribute` and `client_nonce` (16 fresh random bytes, lowercase hex) | Distinct claim |
| `withdraw` | `["e", "<assertion-id>", "", "replace"]` | Permanent, even if received first |
| `dispute` | `["e", "<assertion-id>", "", "dispute"]` | Show objection alongside claim |

| `attribute` values | What I attest |
| --- | --- |
| `name`, nonblank text | I know them by this name. |
| `device`, enrollment ID | I checked this enrollment or recovery request with them. |
| `not_device`, enrollment ID | They told me they lost control of this device. |
| `member_of`, organization UUID, original root ID | I believe they belong to this organization. |
| `same_person`, previous UUID, previous roster's original root ID | I recognize the same person behind both profiles. |

Before normalization or replacement, reject duplicate, unexpected or
wrong-length tags and mixed operations. Ignore unknown schemas and
attributes. Use optional two-field `i` and `p` tags only for necessary
search indexes. Never index event IDs as pubkeys.

Match links by assertion ID and subject pair. Await missing targets.
Only the original signer can withdraw, even after losing authority.
No current enrollment, `attest` or issuer proof is needed. A thief can
suppress that key's claims.

### Who actually vouched?

Keys speak for themselves. Only `assert` and `dispute` may include
one `issuer` identifying the signing enrollment.

```json
["issuer", "<uuid>", "<original-root-id>", "<add-id>", "<acceptance-id>"]
```

Verify issuer history separately. Require the active `app` signer in
that add and acceptance, even for the original device. Speaking for a
profile requires continuous `attest` since enrollment. Without it, a
[same-profile device check](./identity-continuity.md?anchor=can-another-device-vouch-for-mine)
speaks only for the checking device. Await missing proofs. Never trust a
failed profile claim as a key claim.

When enrollment or required rights end, claims become historical.
Exclude them from trust decisions including device checks, memberships
and introductions. Reissue needed claims from a surviving `attest` key
before retirement. Siblings can dispute compromised claims. Withdrawals stand.

[Imported reports](../rust/crates/nostr-social-memory/src/nostr_event.rs)
belong to the publisher. Credit a named `attester` only with the original
signed statement and proofs.

### What about organizations?

Use the same UUIDs, facts and optional rosters. Communities can disagree
about one cooperative's name or board. Preserve competing claims and
sources. Each viewer chooses whom to trust.

`member_of` grants no authority. Check `attest` against the viewer's
accepted roster. The cooperative handles appointments and succession.
If authority is unclear, keep the profile and leave changes pending.

## How a viewer uses the evidence

Count one voice per recognized person per claim across keys and aliases.
Distinguish self-descriptions from trusted independent witnesses for
each attribute. Neither strangers' agreement nor graph distance grants authority.

[Accepting a name](../guides/nostr-compatibility.md?anchor=remember-who-you-followed)
updates Bea's private record. Explicit public vouching signs only the new
`name`. This neither proves a rename nor reserves a username. Bea can separately
withdraw the old claim. Copies may survive.

Show conflicts, sources and status. Preserve the viewer's chosen name.
Dates cannot resolve disputes. Renames leave profiles, followers and rights intact.

### Privacy and delivery

Keep [contacts](../guides/private-contact-memory.md), nicknames and
introductions private by default. Require consent for each public claim.
Issuer details expose roster links. Public introductions connect profiles
even for thieves. Withdrawal cannot erase links. Never publish address
books, phone numbers, emails or their guessable hashes.

Privately encrypt and authenticate the whole signed event, including
subject and issuer, with only necessary history and acceptances. Warn
that recipients can forward proofs. Keep sensitive observations local
when forwarding is unacceptable.

### When no admin can act

Anyone can request a new roster with a surviving or new key. Keep
requests private by default. Sign kind `7368` with empty content and
exactly these tags.

```text
["i", "<uuid>", "subject"]
["type", "identity_recovery"]
["schema", "1"]
["subject_genesis", "<original root ID>"]
["previous_root", "<last accepted roster root ID>"]
["client_nonce", "<16 fresh random bytes in lowercase hex>"]
```

1. **Verify history.** Check signature, UUID, original root ID and signer's
   `app` acceptance of this request. Trace `previous_root` to the saved
   root. Verify missed requests and acceptances. Await gaps. These
   links confer no authority and never serve as roster parents.
2. **Verify Alice.** Check this request ID with her independently or
   require a current `device` claim for it from a friend already trusted
   to identify her. A previously checked phone can be stolen. Old checks,
   names, follows and Alice's own claims cannot vouch for recovery.
   `not_device` only flags its target.
3. **Review.** Show **Continue Alice's profile** with signer, witnesses
   and conflicts. Signer warnings or rival requests require direct
   confirmation with Alice. Only enrolled signers or independent support
   make a rival credible. Never count votes.
4. **Approve explicitly.** Pin the request ID as new root and first
   enrollment. Its signer becomes sole `app` admin. Verify from this
   root alone. Archive old authority. Replays cannot change decisions.

**Wrong choice?** Show credible competing requests even after approval.
Before switching to a fork from an earlier root, verify shared history
and check the exact request directly with Alice. Old witness claims
alone cannot undo a choice.

Keep the profile follow, history, mutes and contact. Review new posting
keys. Viewers may disagree. `same_person` links profiles without changing roster roots.

Recovery restores no file, group, signer or list permissions. Warn
resource admins to suspend old grants and rotate exposed keys. Stolen
devices may retain access until then.

## Signed examples and expected results

Verify the 13 [signed events](../testdata/identity-continuity-v1.json)
and links in any order.

1. `alicePhone` starts the roster. `addLaptop` and `acceptLaptop` enroll
   an independently checked admin. After `retirePhone` the laptop is sole
   admin. `checkPhone` is historical and grants nothing.
2. `bea` and `beaAccept` authorize `name`. `dispute` keeps it visible.
   Ignore wrong-signer `invalidWithdrawal`. Only `withdrawal` retires
   the claim, even arriving first.
3. `replacement` and Bea's `samePerson` link two profiles without changing roots.

In [removal tests](../ts/tests/identityRemoval.test.ts), A enrolls R.
A can retire cleanly. If R removes A, viewers who checked only A pause
both for direct verification. Mutual removals contest both.

If A adds B and B adds C outside R's valid removal of A, quarantine both
adds. Backdating and self-retirement cannot save them or displace R.
If visible before retirement, R can remove C, B, then A.

Keep rosters with the same UUID but different original roots separate.
Reject replayed acceptances and grants from revoked branches even after
a merge. Five devices repeating Bea's claim count once. A crawler quoting
her supplies no firsthand evidence.
