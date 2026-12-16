# Identity across devices and key changes

*Draft v1 · optional [Fact Events](./fact-events.md) profile*

Give a profile a permanent reference. Every signing key, including the first
one, can change. Names, memberships and other attributes can change too.

Alice pairs a laptop with her phone. The phone signs the laptop's enrollment
and the laptop signs its acceptance. Bea signs “I know this person as Alice”
about Alice's profile. Alice can retire the phone, including the key that
started the profile. Bea keeps the same contact. If Alice later loses every
device and recovery key, Bea can introduce her new profile to friends. That
introduction cannot unlock old files.

## What survives a key change?

- A **profile** is a history of keys and permissions. Its reference is the
  pair `(profile UUID, founding roster event ID)`. The first key can retire.
  Neither a UUID alone nor the newest event for it establishes continuity.
- A **person** is someone the viewer recognizes. A private contact can refer
  to multiple profiles over time. Two viewers may disagree. No public,
  universal person identifier or permanent signing key is required.
- A **claim** says who asserted which attribute about which profile. A
  signature establishes authorship. The viewer decides whether to believe it.

### Starting with one Nostr key

Keep two distinct references. A key reference is the full Nostr pubkey.
It works without a profile, roster, extra events or new client. A profile
reference pins the pair above. Generate a fresh random UUID for a new
profile. Use it to find candidate events and the founding ID to distinguish
histories. Keep both fixed across rotations. Never derive the UUID from an
npub. That would make a link discoverable even after unlinking and would
couple otherwise separate identities. Use separate profiles for identities
that should stay apart.

A single device can start a profile. Someone with an existing npub can
optionally [link it for discovery](#social-links-and-recovery). Confirm the
pair before choosing to follow the profile. A link, copied UUID or matching
name cannot convert an existing key follow. [NIP-02](https://github.com/nostr-protocol/nips/blob/master/02.md)
follows still refer to exact keys. Keep each event's actual signer. A
profile follow is a separate choice that stays with the verified history.
See [keeping both graphs in memory](../guides/attested-identity-graph.md)
for the proposed local model.

## Devices attest to each other

Use the [Nostr Identity](./fact-events.md#nostr-identity) kind `7368`
operations in `nostr-identity`. These stricter verification rules apply to
clients opting into this draft. The [generic projector](../ts/src/identityGraph.ts)
groups operations by UUID and sorts them by claimed time. Authenticate
the founding event and walk its history before granting profile authority.
Never use the generic result alone for this purpose.

1. **Start.** The first device self-signs a parentless `add_key` for its
   own `app` key with `admin`. Pin its event ID as the founding operation.
   At first contact verify the presenting enrollment and current roster
   heads, for example by scanning a QR code in person. Until then show
   the profile as unverified.
2. **Pair.** Compare the joining key and profile reference over an authenticated
   channel. An authorized device signs `add_key` with that exact key, purposes,
   minimum capabilities and current roster parents. Enroll each device
   under one purpose, `app`. The joining device checks the terms and signs
   `nostr_identity_key_acceptance` for the same UUID, purpose and exact
   `roster_op_id`. Verify the signer equals the added key. The
   signatures bind both devices to the same decision. No shared seed or
   all-pairs signing ceremony is needed.
3. **Use.** Except for the founder's self-enrollment, require the active add
   and a matching signed acceptance before trusting a key. Track the exact
   active add ID per key. A second add cannot overwrite a live one. Verify
   each operation against its parents. Only an active admin can delegate admin.
   Use `set_key_capabilities` only to narrow or preserve rights. For more
   rights use a new enrollment and acceptance. A device can acknowledge a
   sibling with a signed `device` claim below. No number of acknowledgments
   grants authority. If all ordinary admins are lost, only a previously
   enrolled backup admin can restore roster authority.
4. **Replace.** Enroll and independently verify a successor before retiring
   the last admin. Save the reviewed roster as a private checkpoint. A
   surviving admin can repeat this process after the founder retires.

For this profile, verify acceptances **per enrollment**. Match the signer,
UUID, exact add ID and purpose. Any matching valid acceptance suffices
unless the enrollment is withdrawn. Keep all matches for proof references.
A newer or future-dated acceptance for a different add cannot suppress a
match. A [withdrawal](#when-a-key-withdraws-consent) for any match retires
the whole enrollment. Neither order nor repeated acceptance can restore it.

### Who can change the roster?

Tell people when pairing that **an admin can remove even the founding
device**. An admin can enroll more keys under its control. Two signatures
prove both keys participated. They cannot distinguish an honest upgrade
from a thief controlling the old key and its replacement. Leave admin off
by default. Show which devices can enroll others or speak for the profile.

For v1, a backup with roster authority must be explicitly enrolled before
loss as a separate `recovery` key with `admin` and an acceptance for that
add. It has the same powers, risks and removal rules as any admin. Store
it offline. Explain that another admin can remove the backup, including
an attacker who controls that admin. A `recover` capability alone gives
no roster authority in this profile. Recovering content keys requires
separate provision. A social link or a friend's introduction grants
neither power.

### Roster changes and snapshots

Both identity and group clients need the full set of eligible recipients
before rotating secrets. They can reconstruct it from signed changes or
read it from a verified full revision.

Use signed changes (deltas) for devices. Each `add_key` identifies an
approver and gives the joining device an exact operation to countersign.
Each `tombstone_key` removes one enrollment. This keeps individual updates
small. A new client has to replay history, so retain the signed evidence
and cache the verified result for subsequent syncs.

Link only the reviewed heads with `prev`. On a single branch link just
the preceding operation. At a merge link every reconciled head. Accept
redundant ancestor links from earlier writers after verifying them.
On sync, fetch missing operations and acceptances back to verified history.
An optional [snapshot](./fact-events.md#snapshots) can help find heads.
Reuse a private cached roster only at the exact heads already verified.
Never replace missing proofs, forget a branch or advance trust from a
newer snapshot alone. Keep a recoverable copy of the signed history on
paired devices. A contact card should provide a way to request the proofs
from a device in case relays lose them. Respect the original audience.

## Remove from identity

Keep one action, **Remove from identity**, and one final status, **Removed**.
Omit the public reason by default. Lost, compromised and retired are never
authorization inputs. One action may produce several signed operations.

There are three separate decisions. The roster records what keys signed.
A contact decides which changes to trust. A resource uses its own signed
grants. An observer can pause locally without revoking access for everyone.

### Record the change

Follow each roster operation's `prev` links to the pinned founder. Verify
IDs, signatures, UUID, parents, the signer's exact enrollment, acceptance
and authority at those parents. Reject cycles and unrelated roots. A
missing parent or proof leaves a change pending. Keep listening. A relay
timeout or older head cannot undo a verified change.

For every `add_key`, retain the **enrollment ID of the approving signer**
at its parents. This gives a tree of approvals within the roster history.
A history parent alone says nothing about who approved a device. Resolve
a `tombstone_key` target to the latest unambiguous add for `target_pubkey`
at its parents, including an already retired add. Store that ID with the
removal. Never transfer an old removal to a later enrollment.

- **Old device available.** After verifying the replacement's add and
  signed acceptance, the old device signs its own `tombstone_key` with
  the reviewed roster heads as parents. Any live device can retire itself,
  including a non-admin. This ends its own rights. Earlier enrollments
  keep their existing status without gaining independent verification.
  Contacts can follow a clean handover without meeting the replacement first.
- **Another admin removes the device.** Trace all direct and indirect
  approvals, including through retired keys. Show the administrator the
  affected devices. Quarantine unconfirmed dependents immediately during
  review. Default each to removal. Record explicit signed tombstones for
  those keys and the target.
  Put the descendant removals before the final target tombstone in one
  parent-linked sequence. The final operation commits to the whole review.
  Confirm the surviving admin independently before relying on it. If the
  review cannot finish, stop local use immediately and withhold new grants.
- **Compromise discovered after retirement.** An unaffected admin can
  repeat the tombstone for the retired enrollment and perform the same
  review. This can remove keys the retired device planted. If the pubkey
  has since rejoined, review the old add's descendants by ID and tombstone
  the affected live enrollments explicitly. Never guess which add was meant.

Keep the exact add, acceptance and removal proofs. A raw list of currently
active pubkeys loses this history. Self-retirement by non-admins and the
effect of a repeated tombstone are proposed verification rules. Existing
generic projectors alone do not enforce them.

### When the replacement removes its approver

At first contact verify the profile reference, presenting device's exact
add and current heads over an authenticated channel. A private checkpoint
records that evidence and only the other enrollments the person explicitly
confirmed. Automatic sync, timestamps, votes and ordinary pairing cannot
advance it.

Trace approval edges from the target to the signer, including retired
intermediates. If a replacement removes or demotes its approver, pause
both and their dependent grants locally unless the path passes through
an independently checked successor. A replacement cannot establish its
own independence. Ask the person to confirm the exact add and heads.
Hold other unchecked descendants of a forcibly removed key back to the
last independent check. With no check, hold all of them.

This check affects only local trust. It cannot change which operations
are signed, make a removed key live, or settle a fork. A direct check
can lift a local hold on a still-live key. Otherwise an unaffected admin
must resolve the conflict and re-enroll the intended device. A resource
has its own [signed basis for decisions](#what-changes-in-groups).

### Conflicting histories

Project the same signed evidence the same way, including when a hidden
branch arrives later. Evaluate operations at their parents first. Keep
the evidence even when excluding a branch. No decision below depends on
private checks, cached arrival order, event ID order or claimed dates.

1. **Competing removals.** If concurrently authorized admins remove each
   other, mark both enrollments and their dependent changes **Contested**.
   Apply the same rule to a cycle of concurrent removals or demotions.
   Pause all affected rights, even if one removal was saved earlier.
   Neither side wins. An unaffected admin can settle the conflict by
   merging without the disputed rights and approving fresh enrollments.
2. **Removed signers.** For an uncontested removal, keep the target's
   operations only if they are ancestors of **every** valid removal of
   that enrollment by another admin. A self-retirement cannot rescue a
   branch excluded by another admin. Exclude changes that rely on the
   discarded operations, including indirect additions and late attempts
   to edit the roster. A discarded fork cannot block a merge. If the
   removal evidence itself depends on a disputed change, hold the
   affected paths pending resolution.
3. **Self-retirement alone.** Keep the signer's operations in the ancestry
   of its own retirement. Discard its other branches. If it signed
   incompatible retirements, keep only the common approvals and hold
   the disputed dependents. Preserve independently authorized changes
   by surviving devices. A clean handover needs no new contact check.
4. **Other forks.** Preserve removals. Intersect the surviving capabilities
   of each common enrollment across heads. Quarantine every branch-only
   addition and its dependents, even if locally checked. Conflicting
   enrollments for one key cannot overwrite one another. Keep ambiguous
   targets pending. Never grant a right by merging.
5. **Merge.** An admin with the same active add and admin right in the
   common history and every surviving head, outside any dispute, can
   sign `set_key_capabilities` for itself with unchanged surviving rights
   and `prev` links to every reconciled head. Apply the rules above to
   the combined history. This operation cannot revive a disputed or
   quarantined enrollment. If no such admin survives, pause and use
   [recovery](#reapproval-and-withdrawal).

### Reapproval and withdrawal

After a merge, disputed removals exclude both sides. A quarantined
fork add is inactive and needs no prior tombstone. If a
device is still live, have it retire itself before an unaffected admin
issues a new add. Otherwise use the full removal review. A new add must
descend from applicable roster removals and have a fresh matching
acceptance. Prefer a new key after exposure. Reapproval only helps viewers
who trust the approving admin. Others need a direct check. If no independent
authority survives, use the previously enrolled backup or follow the
[total-loss procedure](#total-loss).

Use an in-history `tombstone_key` for every admin or recovery retirement.
An acceptance withdrawal outside the roster cannot order an admin's grants.
If one arrives, immediately suspend that enrollment. Hold its additions
and their descendants unless already in the ancestry of a verified head
signed by an unaffected surviving admin. Require such an admin to anchor
the removal with a roster tombstone. Never restore an addition merely
because it claims an earlier date.

### What changes in groups?

Each [group revision](./fact-events.md#signed-roster) signs the complete
resulting roster. This costs more bytes per edit but lets each admin inspect
the proposed membership directly. Parent links preserve concurrent edits.
An authorized merge resolves them before the next grant.

For profile-based grants, keep a private signed resource policy binding
the group revision, applied profile heads, exact enrollment IDs, pubkeys
and approval decisions. Evaluate approval paths against this shared
record. A private checkpoint can prompt a pause or an explicit signed
decision. It cannot change membership.

Remove verified losses. Withhold contested devices and unchecked
dependents of a blocked approver, even if admitted automatically earlier.
A hold preserves the distinction between unresolved and revoked. Stop
delivery, sign a revision excluding both held and revoked devices and
rotate exposed keys before publishing again. Batch changes, preserve
unrelated grants and require explicit resource approval and current
eligibility for a return. Rotation cannot recall data already read.

### Social links and recovery

A social `profile` key needs the same add and acceptance with zero
capabilities. A profile admin can unlink it, optionally with reason
`compromised`. The signer can also disown the link.
Scope warnings to that profile. No device count or report count invalidates
an npub globally. Verify a different profile before inviting it. Unlinking
leaves existing grants and separate recovery authority intact. Revoke
exposed recovery keys explicitly and rotate affected secrets.

### Dates and historical events

Record membership by the exact enrollment and removal events. A viewer
can verify “this key was a member at roster revision R”. For display,
**Removal first seen** is the local time this viewer first verified the
removal. Leave it blank if unknown. Avoid “belonged until” because clients
can learn of the same removal at different times.

The signer chooses [NIP-01 `created_at`](https://github.com/nostr-protocol/nips/blob/master/01.md).
An attacker can sign an old-looking event today. Even a verified
[NIP-03 timestamp](https://github.com/nostr-protocol/nips/blob/master/03.md)
on the event ID covers a hash that excludes the signature. The
[proposed v2 digest](https://github.com/nostr-protocol/nips/pull/2569)
also commits to the signature. A verified proof could then show that the
signed bytes existed by a block, without establishing the exact signing
time, who controlled the key or whether a competing branch existed.
Neither proof orders roster changes. No timestamp service is required.

- Preserve previously verified events as history. If a viewer needs to
  show prior verification, keep a private record of the signed event and
  the roster evidence used at the time. This never restores current rights.
- A newly received old-looking statement from a removed or quarantined key
  gets no active trust. A late enrollment must pass the same ancestry, removal
  and fork checks as other enrollments, plus local verification policy.
  Keep valid withdrawals effective regardless of arrival order.

### When a key withdraws consent

Reuse Drive's kind `7368` event with `type=nostr_identity_key_revocation`,
empty content, profile UUID subject, `schema=1`, `key_pubkey`
equal to the signer, `client_nonce`, `revoked_at` equal to `created_at` and
one `purpose` (`app` or `profile`). Require
`["e", "<acceptance-id>", "", "replace"]` pointing to an acceptance by
that signer for that profile and purpose. Check the acceptance's add
against the pinned history. A valid withdrawal for any listed purpose
retires the **entire** acceptance and its enrollment ID permanently, even
for an older multi-purpose acceptance. A second acceptance for the same
add cannot undo withdrawal.

Require a distinct authorized add ID and a fresh acceptance to rejoin.
Apply the [admin withdrawal rules](#reapproval-and-withdrawal) when the
key could enroll devices. Never infer causal order from `revoked_at`.
Keep ambiguous evidence pending. A key can withdraw only its own acceptance.

## People attest to attributes

Reuse the Fact Events envelope and social memory's distinction between claims
and counterclaims. This proposed signed format adds verifiable authorship.
It can express “I know this person as Alice”, “I checked this laptop with
Alice” or “I recognize the person using this new profile”.

Each statement is a [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
event of kind `7368` with empty content. Verify its ID and signature. Use
canonical lowercase hyphenated UUIDs and 64 lowercase hex digits for event
IDs and public keys. This draft event omits the signing fields.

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

Require exactly one `["i", "<uuid>", "subject"]` and one two-element tag
each for `type=identity_attestation`, `schema=1`, `subject_genesis` and
`op`. Authenticate the subject reference before attaching the claim to a
known profile. Only assertions and disputes may include an optional
`issuer` tag as defined below.

- `assert` requires one `attribute` from the table and one
  `["client_nonce", "<32 lowercase hex digits>"]`. Generate 16 fresh random
  bytes per assertion so even a same-second correction has a different ID.
- `withdraw` requires one `["e", "<assertion-id>", "", "replace"]`.
  Permanently retire that assertion, even if the withdrawal arrived first.
  Correct it with a new assertion.
- `dispute` requires one `["e", "<assertion-id>", "", "dispute"]`.
  Show who disagreed. Keep the disputed claim visible.

Validate the raw tags **before** normalization or generic replacement
processing. Reject duplicate fields, unexpected tags, mixed operations and
incorrect field counts. Ignore unsupported schemas and attributes. Optional
two-field `i` and `p` indexes never establish identity or authority. Omit
unnecessary indexes, especially event IDs mistaken for pubkeys.

Resolve links only to an assertion with that exact ID, subject UUID and
founding ID. Keep missing targets pending. Require a withdrawal's signature
from the original key, even if it has since lost authority. No current
enrollment, `attest` capability or `issuer` proof is required for withdrawal.
A stolen key can therefore suppress its own earlier claims. A surviving
device can reissue them.

| Attribute tag after `attribute` | What the signer claims |
| --- | --- |
| `name`, text | I know this person by this name. |
| `device`, add event ID | I checked this specific device enrollment. |
| `member_of`, organization UUID, founding ID | I believe this person belongs to this organization. |
| `same_person`, previous UUID, previous founding ID | I recognize this new profile as the person I knew under the previous profile. |

Require nonblank name text. A device reference must resolve to that subject's
exact active enrollment. A `same_person` link is a directed introduction for
review. Reject a link from a profile reference to itself. Never follow chains
of introductions to merge contacts, roles, keys or permissions.

### Who actually vouched?

By default a key speaks only for itself. To attribute an assertion or
dispute to a profile, include exactly one additional tag.

```json
["issuer", "<uuid>", "<founding-id>", "<add-id>", "<acceptance-id>"]
```

Verify the issuer's history independently. Require the event signer to be
the active `app` key named by this add and its exact acceptance. Require
the proposed `attest` capability at enrollment and continuously since.
Even the founding key must sign an acceptance for profile attribution.
An admin, storage writer or linked social key gains no implicit right to
speak for the person.

Treat missing issuer evidence as pending. Do not silently downgrade an
invalid issuer to a trusted key. Loss of that enrollment or `attest`
makes its endorsements historical. Exclude them from active trust decisions,
including device checks, membership and introductions, until freshly
attested. A surviving `attest` device can issue a profile-attributed
`dispute` to disavow a compromised sibling's claim. Keep verified
withdrawals effective. A timestamp cannot prove a claim predates compromise.

For example, Bea can retire her own phone. Her new device can sign a
fresh claim under the same issuer profile. Viewers who trust Bea need
not trust the phone forever. A bare key signature cannot inherit that
trust just because the key appears in Bea's roster.

[Social memory](../rust/crates/nostr-social-memory/src/nostr_event.rs)
also supports imports where the publisher names another `attester`. Label
these as reports from the publisher. Require the original signed statement
and its evidence before attributing one to the named person.

## How a viewer uses the evidence

Resolve assertions from people the viewer already trusts for the particular
attribute. Show sources, conflicting claims and withdrawn or historical
status. Count one voice per locally recognized person for the same claim,
even across devices or aliases. Separate self-descriptions from independent
witnesses. Unknown keys cannot create trust by agreeing with each other.
Graph distance may help discovery. It never grants authority.

For example, Alice changes her name. A signer correcting an earlier
statement withdraws that exact assertion and asserts the new name. Each
other witness controls their own assertion. If two names remain, show both
with their sources. Never choose by claimed date or silently overwrite the
viewer's accepted name. Changing names leaves the profile, its followers
and its permissions intact.

Before retiring a device, reissue any statements that should stay active
from a surviving `attest` key. The old device's statements then become
historical on retirement. If both keys remain live, the second can
dispute the earlier name and assert the correction. It cannot erase
another key's testimony.

### Privacy and delivery

Keep [contact memory](../guides/private-contact-memory.md), nicknames and
introductions private by default. Never automatically publish `same_person`.
Require a deliberate action for each public claim. A public `issuer` reveals
links to the issuer's roster history. A public introduction links the old
and new profiles, including to whoever controls a stolen device. These
links can persist after withdrawal. Never publish address books, phone
numbers, email addresses or guessable hashes of them.

For private delivery, put the original **signed** `7368` event and required
nonpublic verification evidence inside an authenticated encrypted payload.
Include only the relevant roster ancestry and acceptances. Keep subjects
and issuer tags inside. An unsigned message alone cannot prove authorship
to another viewer. Warn that recipients can forward or publish signed
evidence. If disclosure is unacceptable, keep the observation local.

### Total loss

When all authority is lost, start a new profile with a new UUID and founder.
Friends may attest `same_person` after independently checking the person.
Require at least one already trusted witness independent of both profiles
before offering **Review new profile**. Show the old contact, new reference,
witnesses and conflicts. Verify the new profile directly. Accepting the
change archives the old profile locally. Stop relying on it for new claims
or grants. Keep the contact's private name, notes, personal mute and old
history. Require a fresh choice to follow or trust the new profile.

Prompt resource and group admins to review and revoke the lost profile's
existing grants and rotate affected keys. Otherwise a stolen device may
keep receiving new data. The introduction itself never changes access.
The new profile needs a fresh grant. Social recognition cannot restore an
old signing key or decrypt old data.

## Signed examples and expected results

The [v1 fixture](../testdata/identity-continuity-v1.json) contains 13 signed
events made with disposable test keys. The object keys are labels for this
walkthrough. Verify the event IDs and references independently of file order.

1. `alicePhone` starts the profile. `addLaptop` and `acceptLaptop` establish
   a second admin. Assume the viewer independently verified the laptop and
   saved that checkpoint. `checkPhone` is the laptop's own observation and
   adds no rights. After `retirePhone` the laptop is the sole admin and that
   phone observation is historical. The profile reference stays stable.
2. `bea` and `beaAccept` authorize Bea's key to attest. `name` is her
   profile's statement about Alice. `dispute` records disagreement.
   `invalidWithdrawal` has a valid signature from the wrong key. Ignore
   it. Only `withdrawal` retires the assertion, even if delivered first.
3. `replacement` starts a new profile. `samePerson` is Bea's introduction.
   A viewer who already trusts Bea can review the match. No access moves.

The [signed removal cases](../ts/tests/identityRemoval.test.ts) start with
A enrolling R. R enrolls D in the examples with two branches.

- If A signs its own retirement, R stays active even for a contact who
  checked only A. If R tries to eject A instead, that contact contests
  the change. A direct check of R can settle it.
- If A secretly adds B and B adds C on a branch outside the accepted
  removal of A, quarantine B and C automatically. Even a branch starting
  before R joined cannot displace R or D. Backdating makes no difference.
- If B and C were visible when A retired, an unaffected R can explicitly
  remove C, B and then the retired A. All observers accepting that review
  see the same exclusions. No private device list travels with the removal.
- If A and R remove each other concurrently, contest both in either
  arrival order, even after saving one removal. If A instead signs a
  second branch adding B before retiring itself, that retirement cannot
  rescue B from R's independent removal of A.

Also test a repeated UUID with another founder, a replayed acceptance after
re-enrollment and a revoked admin's concurrent grant followed by a merge.
None authorizes a key. Five devices repeating Bea's claim still represent
one witness. A crawler quoting her supplies no firsthand evidence.

This draft adds verification rules, `attest` and `identity_attestation`.
It does not change deployed roster, social-memory or group behavior.
