# Identity across devices and key changes

*Draft v1 · optional [Fact Events](./fact-events.md) profile*

Alice pairs a laptop with her phone, then retires the phone. Bea follows
Alice's profile, so she still follows Alice. Someone who followed only
the phone's key still follows that key.

## What survives a key change?

- A **key** signs events. Ordinary [Nostr follows](https://github.com/nostr-protocol/nips/blob/master/02.md)
  work unchanged. Always show the actual signer.
- A **profile** keeps the same reference as keys, names and memberships
  change. Its **roster** lists keys and their permissions.
- A **contact** is the person you recognize. Your private contact can
  include several profiles. Others may disagree about who owns them.

A profile reference pairs a **random UUID** with the **founding roster
event ID**. Use the UUID to find events and the founding ID to verify
which history they belong to. Anyone can copy a UUID. Deriving it from
an npub would expose the link even after unlinking.

### Starting with one Nostr key

Keep unrelated profiles separate. Confirm the pair before following a
profile. A name or [linked npub](#social-links-and-recovery) never converts
a key follow. See [posting and following](../guides/nostr-compatibility.md)
and the [in-memory graph design](../guides/attested-identity-graph.md).

## Devices attest to each other

Use [Nostr Identity](./fact-events.md#nostr-identity) kind `7368` events.
An **enrollment ID** is the event ID of an `add_key`. A **head** is a
verified operation with no verified child.

1. **Start.** The first device signs a parentless `add_key` for its own
   `app` key with `admin`. Save this event's ID as the founding ID.
2. **Pair.** Check the profile reference and new key over an authenticated
   channel. An authorized device signs `add_key` with that key, purpose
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

At first contact, verify the reference, presenting device's enrollment
and heads directly, for example by scanning a QR code in person. Until
then show **Unverified**. Save these proofs and any other enrollments the
person explicitly confirms as a private **checkpoint**. Pairing, syncing,
dates and votes cannot advance it.

### Who can change the roster?

Only an active admin can grant `admin`. Leave it off by default. At pairing
show which keys can enroll devices or speak for the profile. Warn that an
admin can remove the founder or add a device it controls. A thief who
controls both devices can produce both signatures.

Never overwrite a live enrollment. Use `set_key_capabilities` only to
keep or reduce rights. More rights require a new enrollment and acceptance.

For backup, enroll a separate offline `recovery` key with `admin` and
its own acceptance before loss. Any other admin can remove it.
`recover` alone cannot change the roster. Back up content keys separately.

### Must all admins sign for each device?

No. Pairing takes two signatures. Other admins can independently check
the enrollment and sign a [`device` claim](#people-attest-to-attributes)
with their own keys. This needs no `issuer` or `attest` right. Show who
checked it. The claim grants no rights.

### Roster changes and snapshots

Devices sign individual changes. A new client replays the history.
Groups [sign the full list](#what-changes-in-groups). Both need the
complete recipient list before rotating secrets.

- Link the preceding operation with `prev`. At a merge link every reviewed
  head. Accept older writers' extra ancestor links after verification.
- Follow parents back to the pinned founder. Check each ID, signature,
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
On forced removal, hold all unchecked descendants up to each independent
check. Without a checkpoint, hold them all.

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
If all three are contested, recovery needs an unaffected backup admin.
If A also removed or contested the backup, start a [new profile](#total-loss).

Requiring two signatures for every admin change would limit what one
stolen key could do. With only a phone and laptop, losing either would
also prevent the other from replacing it. This draft allows one admin to act.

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
If no admin can act, use the enrolled backup or follow [Total loss](#total-loss).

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

Keep past events and their verification proofs privately as history.
Backdating restores no trust to a removed or quarantined key. Check late
enrollments normally and honor valid withdrawals in any arrival order.

## People attest to attributes

Bea signs “I know this person as Alice.” Alice's profile is the subject.
Bea's key signs the claim. Each viewer decides whether to trust Bea.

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
| `device`, add ID | I checked this exact active enrollment of the subject. |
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
`issuer` tag. Use exactly one to speak for a profile.

```json
["issuer", "<uuid>", "<founding-id>", "<add-id>", "<acceptance-id>"]
```

Verify the issuer's history separately. The signer must be the active
`app` key in that add and acceptance, with `attest` continuously since
enrollment. Even the founder must sign an acceptance. No role implies
`attest`. Keep missing proofs pending. Never treat a failed profile claim
as a trusted key claim.

When the enrollment or `attest` ends, its claims become historical.
Exclude them from current trust decisions, including device checks,
memberships and introductions.
Reissue any needed claims from a surviving `attest` key before retirement.
A sibling can dispute a compromised key's claims. Withdrawals still stand.

[Imported reports](../rust/crates/nostr-social-memory/src/nostr_event.rs)
belong to the publisher. Credit a named `attester` only with the original
signed statement and proofs.

## How a viewer uses the evidence

Count one voice per recognized person per claim, across devices and aliases.
Separate self-descriptions from trusted independent witnesses for that
attribute. Agreement among strangers and graph distance grant no authority.

If Alice changes her name, Bea can withdraw her old assertion and sign a
new one. A second device can dispute the old name and assert the new one.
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

### Total loss

If all authority is lost, start a new profile with a fresh UUID and founder.
Friends who check the person independently can introduce the new profile
with `same_person`. Reject self-links. Never chain introductions or use
them to merge contacts or transfer authority.

Offer **Review new profile** only with at least one trusted witness
independent of both profiles. Show the old contact, new reference,
witnesses and conflicts. Check the new profile directly. On acceptance,
archive the old profile locally and stop relying on it for new claims
or grants. Keep the contact's name, notes, mute and history.

Following, trust and access each require a fresh decision. Prompt admins
to revoke old grants and rotate keys. Otherwise a stolen device may keep
receiving data. An introduction cannot recover keys or decrypt old files.

## Signed examples and expected results

Verify the 13 [signed events](../testdata/identity-continuity-v1.json)
and their links in any order.

1. `alicePhone` starts the profile. `addLaptop` and `acceptLaptop` enroll
   an independently checked admin. After `retirePhone` the laptop is sole
   admin. Its `checkPhone` observation is historical and grants no rights.
2. `bea` and `beaAccept` authorize Bea's `name` claim. `dispute` leaves it
   visible. Ignore `invalidWithdrawal` from the wrong signer. Only
   `withdrawal` retires it, even when received first.
3. `replacement` starts a new profile. Bea's `samePerson` opens review
   for viewers who trust her. No access moves.

In the [removal tests](../ts/tests/identityRemoval.test.ts), A enrolls R.

- A can retire cleanly. If R removes A, a viewer who checked only A pauses
  both pending a direct check. Concurrent mutual removals contest both.
- If A adds B and B adds C outside R's valid removal of A, quarantine B
  and C. Backdating or self-retirement cannot save them or displace R.
  If visible before retirement, R can explicitly remove C, B, then A.

Reject copied UUIDs with another founder, replayed acceptances and grants
from a revoked branch after a merge. Five devices repeating Bea's claim
count once. A crawler quoting her supplies no firsthand evidence.
