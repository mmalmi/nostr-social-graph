# Identity across devices and key changes

*Draft v1 · optional [Fact Events](./fact-events.md) profile*

Bea can save Alice by name before Alice has a Nostr key. Later she can
follow Alice across key changes. Someone who follows only the phone's
key still follows that key.

## What survives a key change?

An **identity** can be a person, an organization or another entity.
Give it a random UUID. Each viewer chooses which names, keys and other
attributes they associate with it. An identity needs no key or admin.

- A **contact** is the viewer's private record. Keep its UUID when
  linking or unlinking keys and profiles. Never publish it by default.
- A **key** signs events. Ordinary [Nostr follows](https://github.com/nostr-protocol/nips/blob/master/02.md)
  work unchanged. Always show the actual signer.
- A **profile** adds a signed roster of keys and permissions. It can
  exist without a linked social key. Even if Alice loses every key, the
  profile and Bea's choices survive.

People can make [facts](./fact-events.md#subject-and-content) about a
shared UUID without a roster. The signer speaks for themselves. A name,
UUID or claim alone grants no rights. Anyone can copy a UUID.

A roster uses the profile's UUID. Reuse an existing identity UUID if
you want others to connect the records. A private contact can also
link to a profile with a different UUID.

Pin the profile's **UUID and founding roster event ID**. Use the UUID
for discovery and the pair for verification. Both stay fixed.
The **roster root** starts at the founding event. Only an explicit
[social recovery](#when-no-admin-can-act) decision can change it.
Never derive the UUID from an npub. That would expose the link even
after unlinking.

### Starting with one Nostr key

Keep unrelated profiles separate. Verify the pair before linking a
profile to a contact or following it. A name or
[linked npub](#social-links-and-recovery) never converts a key follow.
See [posting and following](../guides/nostr-compatibility.md)
and the [in-memory graph design](../guides/attested-identity-graph.md).

Pin **continuity v1** with the pair and carry that choice in trusted
invitations and backups. Older clients can interpret the same events
by date. Never switch rules on missing evidence. If the version is
unsupported, leave profile decisions pending. Ordinary key follows
still work.

## Devices attest to each other

A **device key** identifies an app installation or browser profile.
One phone can hold several. Losing it can expose them all. The wire
purpose is `app`.

Use [Nostr Identity](./fact-events.md#nostr-identity) kind `7368` events.
An **enrollment ID** is the ID of an `add_key` or an explicitly accepted
[recovery request](#when-no-admin-can-act). A **head** is a verified operation with
no verified child.

1. **Start.** The first device signs a parentless `add_key` for its own
   `app` key with `admin`. Save this event's ID as the founding ID.
2. **Pair.** Check the profile reference and new key over an authenticated
   channel. An active admin signs `add_key` with that key, purpose
   `app`, minimum permissions and the reviewed heads as parents. The new
   device checks the terms and signs `nostr_identity_key_acceptance`.
3. **Verify.** Match the acceptance's signer, UUID, purpose and
   `roster_op_id` to the active enrollment. Only the founder can join
   without accepting. Keep all matches. One suffices unless the enrollment
   was [withdrawn](#when-a-key-withdraws-consent). A later acceptance for
   another enrollment has no effect.
4. **Replace.** Enroll and independently check a successor before retiring
   the last admin. Even the founding key can retire.

**Can someone else claim my device?** Anyone can name your key in an
`add_key`. Until your key signs acceptance of that exact enrollment, treat
it as an invitation. Grant no rights and omit it from membership and
profile lookups. An acceptance for another profile or add cannot be reused.

At first contact, verify the reference, current roster root, presenting
device's enrollment and heads, for example by scanning a QR code. Until
then show **Unverified**. Save these proofs and any other enrollments the
person explicitly confirms as a private **checkpoint**. Pairing, syncing,
dates and votes cannot advance it.

### Who can change the roster?

After founding, check the signer's active enrollment at the parents.

| Operation | Who can sign |
| --- | --- |
| `add_key` | An admin. Never overwrite a live enrollment. |
| `tombstone_key` | An admin, or the active key retiring itself. |
| `set_key_capabilities` | An admin. Keep or reduce rights only. A merge has [stricter rules](#conflicting-histories). |
| `rotate_secret_epoch`, `repair_secret_wraps` | An admin with `decrypt_secret_epochs`. Wrap only for active keys with `receive_secret_wraps`. |

More rights require a new enrollment and acceptance. Grant `admin`
explicitly. A stolen admin can remove the founder or enroll a key the
thief controls. The thief can produce both signatures. Neither `write`
nor `attest` grants roster authority.

For backup, enroll a separate offline `recovery` key with `admin` and
its own acceptance before loss. Any other admin can remove it.
`recover` alone cannot change the roster. Back up content keys separately.

### Can another device vouch for mine?

Yes. The phone adds a laptop. On a tablet, offer **Verify laptop**.
Show the requested rights and compare a code or scan the laptop's QR
code directly. Sign only after the user confirms. Other devices can do
the same when online. Pairing never waits for everyone.

Use a [`device` claim](#people-attest-to-attributes) naming the laptop's
exact add. Bind the tablet's own add and acceptance with [`issuer`](#who-actually-vouched)
in the same profile. Any active `app` device can sign this check. It
needs no admin rights. Keep checks private by default.

First [resolve the phone's removal](#conflicting-histories) without the
laptop's help. A directly confirmed tablet's check can then keep that
exact laptop enrollment. Both must be active and undisputed. Use the
viewer's checkpoint or the resource's signed policy for confirmations.

The check covers only the laptop. Never chain checks or count one as a
vote. Two keys added by a thief cannot clear each other. A stolen laptop
cannot use an old check to justify removing the phone.

Recheck both enrollments and the claim on every change. A late check
can resolve a local hold. If the check was the only basis for keeping
the laptop, losing it restores the hold. A check cannot override removal,
withdrawal, a disputed enrollment or an excluded fork. Shared grants still require a signed
resource decision.

### Roster changes and snapshots

Devices sign individual changes. A new client replays the history.
Groups [sign the full list](#what-changes-in-groups). Both need the
complete recipient list before rotating secrets.

- Link the preceding operation with `prev`. At a merge link every reviewed
  head. Accept older writers' extra ancestor links after verification.
- Follow parents back to the accepted roster root. Check each ID, signature,
  UUID, parent and the signer's exact enrollment, acceptance and authority
  at those parents. Reject cycles and unrelated roots. The [generic
  projector](../ts/src/identityGraph.ts) uses UUID and claimed time alone
  to group and order changes. It cannot establish continuity.
- Record which enrollment approved each add. Parent links show
  history. Approval links show who enrolled whom.
- Fetch missing operations and acceptances. Keep incomplete changes
  pending and keep listening. Neither silence nor an older head undoes a
  verified change. A [snapshot](./fact-events.md#snapshots) can locate heads.
  It cannot replace proofs or erase a branch. Reuse a cached roster only
  at the exact verified heads.
- Keep signed history on paired devices. Contact cards should let the
  original audience request proofs if relays lose them.

## Remove from identity

Use one action, **Remove from identity**, and one final status, **Removed**.
Keep reasons private by default. Loss, theft and retirement use the same
authorization rules.

### Record the change

A `tombstone_key` removes one enrollment. At its parents, resolve
`target_pubkey` to the latest unambiguous add, even if retired. Keep the
add ID, acceptance and removal proof. Never apply it to a later enrollment.

**Retiring a device.** Any active device can sign its own tombstone,
including a non-admin. Check the replacement's enrollment and acceptance
first. Link the reviewed heads. This ends only the retiring device's rights.
Contacts can follow a clean handover without another check. A retired
key can still sign conflicting history. Before erasing it, check that
you can recover your data and no other account depends on it.

**Removing another device.** Independently verify the surviving admin.
Show every device the target approved directly or indirectly, even through
retired keys. Suspend unconfirmed devices immediately and default to
removing them. Sign a chain of tombstones for the selected devices,
then the target. If review stalls, stop local use and withhold new grants.

**Discovering theft later.** An unaffected admin can repeat a retired
device's tombstone and review its approvals. If the key has rejoined,
trace the old enrollment by ID and explicitly remove affected live
enrollments. Never guess which enrollment a tombstone targets.

### When the replacement removes its approver

Suppose the laptop removes or demotes the phone that enrolled it. Unless
you independently checked the laptop or an intervening device, pause both
and their dependent grants locally. Trace approvals through retired keys.
On forced removal, hold unchecked descendants up to each direct
confirmation. An [independent device check](#can-another-device-vouch-for-mine)
can spare one eligible device from that hold.

For a direct check, show the dispute and verify the exact enrollments
and heads the person confirms. Save that choice privately. Follow the
confirmed history locally. Neither a replay nor a new operation from a
removed enrollment on an older branch can undo this check. A local
choice cannot revive a removed key or change the shared roster or grants.

### Can two admins outvote a third?

Suppose you independently checked admins A, B and C. Someone steals A
and removes B and C. B and C can each sign a removal of A from the last
heads where they held admin rights. Both must target the same enrollment.

Show the two objections together. Count only admins independently checked
before the dispute, once per target, whoever enrolled them. Exclude retired
and withdrawn keys. Unchecked devices and endorsements add no votes.

[Two majorities can conflict](../ts/tests/identityRemoval.test.ts).
A and B can sign to remove C while A and C sign to remove B. Use the
count to guide a direct check. Never let it decide the shared roster.
If all three are contested, try an unaffected backup admin, then
[social recovery](#when-no-admin-can-act).

Requiring two signatures for every admin change would limit what one
stolen key could do. With only a phone and laptop, losing either would
also prevent the other from replacing it. This draft allows one admin to act.

### What if two of my three devices are stolen?

Use your remaining device. If it is still an undisputed admin, remove
both stolen keys, review their approvals and rotate exposed secrets.
Keep the profile. A late counter-removal can still trigger a dispute.

Friends can report the stolen devices without knowing which one you
kept. After checking with you, Bea signs a `not_device` claim for each
lost enrollment. Send reports privately by default. She can also
withdraw her own claims. Withdrawal alone says nothing about theft.

If no admin can act, [start a new roster](#when-no-admin-can-act) for
the same profile. Ruling out two devices cannot prove who holds the third.

### Conflicting histories

Recheck all evidence when a branch arrives late. Verify each operation
at its parents first. Keep excluded evidence. Never break ties by arrival
order, event ID, date or private checkpoint.

1. **Mutual removals.** Mark both sides and dependent changes **Contested**,
   even if one removal was already saved. Pause affected rights. Treat any
   cycle of concurrent removals or demotions the same way.
2. **Removal by another admin.** Keep the removed signer's operations
   only if you can reach them by following parents from **every** valid
   removal of that enrollment by another admin.
   Self-retirement cannot save an excluded branch.
   Discard dependent changes too. They cannot block a merge. If a removal
   depends on disputed evidence, hold the affected paths.
3. **Self-retirement alone.** Keep only the signer's operations leading
   to its retirement. For conflicting retirements, keep common approvals
   and hold disputed dependents. Preserve independent changes by survivors.
4. **Other forks.** Keep removals and only those permissions each common
   enrollment retains on every branch. Quarantine additions missing from
   any branch and their dependents, even if locally checked. Keep ambiguous
   targets pending. Conflicting adds for one key cannot overwrite each other.
5. **Merge.** An undisputed admin must hold the same active enrollment
   and admin right in the common history and every surviving head. It signs
   `set_key_capabilities` for itself with unchanged surviving rights and
   links all reconciled heads. Recheck the combined history. Exclude both
   sides of disputed removals. A merge cannot add rights or revive keys.
   Use [fresh enrollments](#reapproval-and-withdrawal) for returning devices.

### Reapproval and withdrawal

An unaffected admin can issue a fresh add after all applicable removals.
Require fresh acceptance. Prefer a new key after exposure. A quarantined
add on a fork needs no tombstone. A live device must retire or
go through removal first. Viewers who distrust the admin need a direct check.
If no admin can act, use the enrolled backup or [social recovery](#when-no-admin-can-act).

### When a key withdraws consent

A key can withdraw its own acceptance with Drive's kind `7368` event.
Require empty content, the profile UUID as subject and these fields.

- `type=nostr_identity_key_revocation`, `schema=1`, `client_nonce`
- `key_pubkey` equal to the signer, `revoked_at` equal to `created_at`
- One `purpose` (`app` or `profile`) and one
  `["e", "<acceptance-id>", "", "replace"]`

Match the acceptance to the signer, profile, purpose and pinned add.
Keep ambiguity pending. Withdrawal of any listed purpose permanently
retires the whole enrollment, including older multi-purpose acceptances.
A second acceptance cannot revive it.

Admin and recovery keys also need a roster tombstone. A withdrawal
alone cannot show which approvals came first. Suspend the key immediately.
Hold all devices it added, directly or indirectly, unless their adds
already appear in the history of a verified head signed by an unaffected
surviving admin. Require such an admin to sign the tombstone.

### What changes in groups?

Admins sign the full membership in each [group revision](./fact-events.md#signed-roster).
Merge concurrent revisions before granting access.

For profile grants, sign a private resource policy recording the group
revision, profile heads, enrollment IDs, pubkeys and decisions. Use this
shared record to check approvals. Private checks can prompt a pause or
a signed update.

Stop delivery to revoked or contested devices and unchecked dependents
of blocked keys, including earlier automatic admissions. Exclude them in
one revision and rotate exposed keys before publishing. Preserve unrelated
grants. A return needs current eligibility and explicit resource approval.
Rotation cannot recall data already read.

### Social links and recovery

For discovery, enroll a social npub with purpose `profile`, no capabilities
and its own acceptance. An admin can unlink it, optionally citing
`compromised`. The key can also withdraw. Warn only about that profile.
No vote count invalidates an npub globally.

Verify a different profile before inviting it. Unlinking leaves existing
grants and separate recovery authority intact. Explicitly revoke exposed
recovery keys and rotate affected secrets.

### Dates and historical events

Show membership at a roster revision. **Removal first seen** is when
this viewer first verified the removal. Leave it blank if unknown.

Signers can backdate [`created_at`](https://github.com/nostr-protocol/nips/blob/master/01.md).
[NIP-03](https://github.com/nostr-protocol/nips/blob/master/03.md) timestamps
the event ID, which excludes the signature. [Proposed v2](https://github.com/nostr-protocol/nips/pull/2569)
also covers the signature. It could show the signed bytes existed by a
block. Neither proves signing time, control of the key or roster order.
Timestamps are optional.

An app can privately save an immutable [Hashtree index](https://github.com/mmalmi/hashtree/tree/master/rust/crates/hashtree-nostr)
root with its checkpoint. Verify the full signed event under `by-id`.
An independently saved root can show what it contained before a
compromise. A newly supplied index can contain backdated events.
Absence proves nothing. No index is required for verification.

Keep past events and their verification proofs privately as history.
Backdating restores no trust to a removed or quarantined key. Check late
enrollments normally and honor valid withdrawals in any arrival order.

## People attest to attributes

Bea signs “I know this person as Alice.” These claims target a signed
profile, so they always include its founding ID. For an identity without
a roster, use ordinary facts instead. Each viewer decides whether to
trust Bea.

Use a signed kind `7368` event with empty content. Verify its ID and
signature. Use lowercase hyphenated UUIDs and 64 lowercase hex digits
for IDs and pubkeys. This example omits the signing fields.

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

Require one subject tag as shown and one two-field tag each for `type`,
`schema`, `subject_genesis` and `op`. Authenticate the subject UUID and
founding ID together. Use `identity_attestation` and schema `1`.

| Operation | Required extra tags | Effect |
| --- | --- | --- |
| `assert` | One `attribute` and one `client_nonce` with 16 fresh random bytes as lowercase hex | Make a distinct claim. |
| `withdraw` | One `["e", "<assertion-id>", "", "replace"]` | Permanently retire that claim, even if the withdrawal arrives first. |
| `dispute` | One `["e", "<assertion-id>", "", "dispute"]` | Show the objection and keep the claim visible. |

| Values after `attribute` | Meaning |
| --- | --- |
| `name`, nonblank text | I know this person by this name. |
| `device`, enrollment ID | I checked this exact enrollment or recovery request with the person. |
| `not_device`, enrollment ID | The person told me they no longer control this device. |
| `member_of`, organization UUID, founding ID | I believe this person belongs to this organization. |
| `same_person`, previous UUID, previous founding ID | I recognize this new profile as the person behind the previous one. |

Check raw tags before normalization or replacement. Reject duplicates,
unexpected tags, mixed operations and wrong field counts. Ignore unknown
schemas and attributes. Optional two-field `i` and `p` tags only aid search.
Omit unnecessary indexes. Never index event IDs as pubkeys.

Match each link to the exact assertion ID and subject pair. Keep missing
targets pending. Only the original signing key can withdraw a claim,
even after losing authority. Withdrawal needs no current enrollment,
`attest` right or issuer proof. A thief can suppress that key's claims.

### Who actually vouched?

A key speaks for itself. Only `assert` and `dispute` may include an
`issuer` tag. Use exactly one to identify the signer's enrollment.

```json
["issuer", "<uuid>", "<founding-id>", "<add-id>", "<acceptance-id>"]
```

Verify the issuer's history separately. The signer must be the active
`app` key in that add and acceptance. Even the founder must accept.
Speaking for a profile requires `attest` continuously since enrollment.
For a [`device` assertion within the same profile](#can-another-device-vouch-for-mine),
`issuer` can identify the checking device alone. Without `attest` it
speaks only for itself. Keep missing proofs pending. Never treat a
failed profile claim as a trusted key claim.

When the enrollment or required permission ends, its claims become historical.
Exclude them from current trust decisions, including device checks,
memberships and introductions.
Reissue any needed claims from a surviving `attest` key before retirement.
A sibling can dispute a compromised key's claims. Withdrawals still stand.

[Imported reports](../rust/crates/nostr-social-memory/src/nostr_event.rs)
belong to the publisher. Credit a named `attester` only with the original
signed statement and proofs.

### What about organizations?

Use the same UUIDs, facts and optional rosters. Two communities can
recognize the same cooperative yet disagree about its name or which
board represents it. Keep the competing claims and their sources.
Each viewer chooses whom to trust.

A `member_of` claim grants no right to speak for the cooperative.
Check `attest` against the roster that viewer accepts. How the
cooperative appoints a board or verifies a successor is up to it.
If authority is unclear, keep the profile and leave the change pending.

## How a viewer uses the evidence

Count one voice per recognized person per claim, across devices and aliases.
Separate self-descriptions from trusted independent witnesses for that
attribute. Agreement among strangers and graph distance grant no authority.

[Accepting a new name](../guides/nostr-compatibility.md#remember-who-you-followed)
changes only Bea's private record. If she also chooses to vouch for
Alice publicly, sign a `name` assertion with the new name alone.
This says Bea knows Alice by that name. It does not reserve a username
or prove a rename. Bea can separately withdraw her earlier assertion.
Copies of the old name can survive withdrawal.
Show conflicting names, sources and status. Preserve the viewer's
chosen name. Dates cannot settle the disagreement. The change leaves
Alice's profile, followers and permissions intact.

### Privacy and delivery

Keep [contacts](../guides/private-contact-memory.md), nicknames and
introductions private by default. Require a deliberate action per public
claim. An issuer reveals roster links. A public introduction links profiles
even to a thief. Withdrawal cannot erase those links. Never publish address
books, phone numbers, emails or guessable hashes of them.

For private delivery, encrypt and authenticate the signed event, including
subject and issuer, with only the required history and acceptances. Warn
that recipients can share the proofs. Keep sensitive observations local
if forwarding would be unacceptable.

### When no admin can act

Social recovery changes which roster a viewer trusts for the same
profile. A surviving device or a new key can sign a recovery request.
Use kind `7368`, empty content and exactly these tags.

```text
["i", "<uuid>", "subject"]
["type", "identity_recovery"]
["schema", "1"]
["subject_genesis", "<original founding ID>"]
["previous_root", "<last accepted roster root ID>"]
["client_nonce", "<16 fresh random bytes in lowercase hex>"]
```

Anyone can request recovery. Keep it private by default.

1. Verify the signature, UUID, founding ID and the signer's `app`
   acceptance of this exact request. Match `previous_root` to your
   saved root. If you missed recoveries, verify each signed request and
   acceptance back to that root. Keep gaps pending. These links explain
   the history. They confer no authority.
2. Check the request ID with Alice through an independent channel, or
   use a current `device` claim for that ID from a friend you already
   trust to identify her. A previously checked phone can be stolen.
   Past checks, names, follows and Alice's own claims cannot vouch for
   recovery. A friend's `not_device` report flags only the named
   enrollment. It cannot choose a successor.
3. Show **Continue Alice's profile** with the signer, witnesses and
   conflicts. Require a direct check with Alice for a warning about the
   signer or competing requests. A rival request needs an enrolled
   signer or independent support to raise a conflict. Ignore strangers'
   unsupported requests. Never count votes.
4. Only on explicit approval, pin the chosen request ID as the new
   roster root and first enrollment. Its signer starts as sole `app`
   admin. Verify later operations from this root alone. `previous_root`
   links decisions, never roster parents. Archive prior authority.
   A replay cannot change a decision.

**Chose the wrong roster?** A competing request can branch from
an earlier root. Show it for review even after a decision. Verify the
shared history and check the exact request with Alice directly before
switching. An old witness claim alone cannot undo your choice.

Keep the same profile follow, history, mutes and contact. Review new
posting keys. Other viewers can disagree. A `same_person` claim only
connects separate profiles. It never changes a roster root.

Social recovery restores no file, group, signer or list permissions.
Warn resource admins to suspend old grants and rotate exposed keys.
The stolen devices may still have access until they do.

## Signed examples and expected results

Verify the 13 [signed events](../testdata/identity-continuity-v1.json)
and their links in any order.

1. `alicePhone` starts the profile. `addLaptop` and `acceptLaptop` enroll
   an independently checked admin. After `retirePhone` the laptop is sole
   admin. Its `checkPhone` observation is historical and grants no rights.
2. `bea` and `beaAccept` authorize Bea's `name` claim. `dispute` leaves it
   visible. Ignore `invalidWithdrawal` from the wrong signer. Only
   `withdrawal` retires it, even when received first.
3. `replacement` and Bea's `samePerson` describe two profiles.
   The introduction leaves both roster roots unchanged.

In the [removal tests](../ts/tests/identityRemoval.test.ts), A enrolls R.

- A can retire cleanly. If R removes A, a viewer who checked only A pauses
  both pending a direct check. Concurrent mutual removals contest both.
- If A adds B and B adds C outside R's valid removal of A, quarantine B
  and C. Backdating or self-retirement cannot save them or displace R.
  If visible before retirement, R can explicitly remove C, B, then A.

Reject copied UUIDs with another founder, replayed acceptances and grants
from a revoked branch after a merge. Five devices repeating Bea's claim
count once. A crawler quoting her supplies no firsthand evidence.
