# Identity across devices and key changes

*Draft v1 · optional [Fact Events](./fact-events.md) profile*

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

Use separate profiles for identities that should stay apart. An ordinary
Nostr pubkey remains usable on its own. Linking an existing social npub for
discovery is optional. Existing clients can keep displaying events by their
actual signer. Never change the signer in a stored event.

## Devices attest to each other

Use the [Nostr Identity](./fact-events.md#nostr-identity) kind `7368`
operations in `nostr-identity`. These stricter verification rules apply to
clients opting into this draft. Generic roster projection alone is insufficient.

1. **Start.** The first device self-signs a parentless `add_key` for its
   own `app` key with `admin`. Pin its event ID as the founding operation.
   At first contact authenticate the pair, for example by scanning a QR code
   in person. Otherwise show it as unverified. Store verified heads privately.
2. **Pair.** Compare the joining key and profile reference over an authenticated
   channel. An authorized device signs `add_key` with that exact key, purposes,
   minimum capabilities and current roster parents. Enroll each device
   under one purpose, `app`. The joining device checks the terms and signs
   `nostr_identity_key_acceptance` for the same UUID, purpose and exact
   `roster_op_id`. Verify the signer equals the added key. The
   signatures bind both devices to the same decision. No shared seed or
   all-pairs signing ceremony is needed.
3. **Use.** Except for the founder's self-enrollment, require the active add
   and matching projected acceptance before trusting a key. Track the exact
   active add ID per key. A second add cannot overwrite a live one. Verify
   each operation against its parents. Only an active admin can delegate admin.
   Use `set_key_capabilities` only to narrow or preserve rights. For more
   rights use a new enrollment and acceptance. A device can acknowledge a
   sibling with a signed `device` claim below. No number of acknowledgments
   grants authority. A separate recovery key acts only within the recovery
   policy agreed before loss.
4. **Replace.** Enroll and independently verify a successor before retiring
   the last admin. Save the reviewed roster as a private checkpoint. A
   surviving admin can repeat this process after the founder retires.

**Trust limit.** A single admin can still enroll a key it controls and
give it `attest` or `admin`. The two signatures prove both keys participated.
They do not prove that two independent people approved. Do not grant admin
by default to each paired device. Show users which devices can add others
and which can speak for them.

### Conflicting histories

For roster operations, `prev` names roster parents, including those signed by
other authorized keys. Follow them back to the pinned founding operation.
Reject unrelated roots, cycles and unauthorized operations. Check event IDs,
signatures, subjects and required fields before using any history. A relay
timeout, partial history or an older head cannot undo a verified change.
Keep listening for missing evidence. These rules cannot detect a change
withheld by every source.

1. If neither head descends from the other, pause grants. Keep only the
   same enrollments and capabilities that survive on **every** branch.
   Apply all verified removals. Quarantine additions outside that common
   history, including concurrent grants by a removed admin and their
   descendants. Recheck previously seen grants when a fork arrives late.
2. To merge, a surviving admin signs `set_key_capabilities` for itself with
   its unchanged surviving capabilities and `prev` links to **all** divergent
   heads. Require the same admin enrollment on every branch. A merge keeps
   removals and never activates a quarantined grant. Keeping that device
   requires a fresh `add_key` descending from the merge and a fresh acceptance.
3. A recovery key cannot act after its own removal in an ancestor. If the
   recovery key and last admin concurrently remove one another, honor both
   removals and start a fresh profile. Never use timestamps to pick a winner.
   If no authority survives, follow the total-loss procedure below.

## What can be revoked?

- **Enrollment.** An authorized roster `tombstone_key` removes the target
  within this profile. Rejoining requires an authorized `add_key` descending
  from the tombstone via `prev` and a fresh acceptance naming the new add.
  Prefer a new key if the old one may be exposed.
- **Social link.** Require the same two signatures for a `profile` key with
  zero capabilities. A single profile admin can unlink it, optionally with
  reason `compromised`. The social signer can also disown the link. Show
  the warning only in the context of this trusted profile. A compromised
  key may point elsewhere, so require fresh verification before inviting
  a different profile.
  No device count or report count invalidates an npub globally. An admin
  able to enroll devices could manufacture a voting majority.
- **Recovery.** Use a separate key. Unlinking never silently changes recovery
  rights. If a compromised key had secret or recovery access, separately
  revoke that authority, review its enrollments and rotate affected secrets.
- **Access.** Use [Groups](./fact-events.md#groups) for membership and
  key rotation. Applications following a pinned profile remove affected
  device grants and rotate affected keys on verified loss. An unlink alone
  leaves those grants intact. A group removal has no effect on a person's
  other profiles or groups.

### Remove from identity

Use one action, **Remove from identity**, and one resulting status,
**Removed**. People cannot always tell whether someone used a missing
device. Omit the public reason by default. Labels such as lost, compromised
or retired never decide which keys remain trusted.

Show the devices the key admitted, including indirect additions. Let the
user confirm the last roster they independently checked. For a routine
upgrade they can verify the current list, including the replacement key.
When unsure, use the last known safe list or none. Never delay removal
while waiting for a review.

After verifying a roster removal against its parent state or a
[self-withdrawal](#when-a-key-withdraws-consent), each viewer applies
the following rule to its pinned profile, even on a single branch.

1. **Remove** the exact enrollment. For a tombstone resolve `target_pubkey`
   to its active add in the parent state. Keep the signed evidence.
2. **Trace approvals.** For every accepted `add_key`, record which exact
   enrollment authorized its signer in the parent state. Follow those
   approval links from the removed enrollment through every generation,
   even through keys that have since retired. A `prev` link alone cannot
   establish who approved a device.
3. **Quarantine automatically.** Stop a path at an enrollment independently
   verified in the viewer's last safe checkpoint. Quarantine every other
   dependent enrollment on that path. Without a checkpoint, quarantine
   all descendants. Recompute on late evidence. Missing authorization
   evidence leaves a grant pending. A later checkpoint cannot clear a
   recorded removal or quarantine, including a [fork](#conflicting-histories).
4. **Enforce locally.** Contacts independently reject quarantined keys for
   admin, recovery, attestation and access decisions. Resource admins stop
   delivering secrets, remove affected grants and rotate exposed keys as
   for a verified removal. Preserve unrelated grants. Neither action needs
   the cooperation of the affected devices.
5. **Restore deliberately.** Require a fresh add by an unaffected admin
   and a matching new acceptance. The add must descend from the tombstone.
   For self-withdrawal, apply the distinct-add rule below. Tombstone any
   still-live enrollment before reusing its pubkey. A quarantined key
   cannot approve itself or its descendants. If no independent authority
   remains, use prearranged recovery or the [total-loss procedure](#total-loss).

A checkpoint records the pinned history, reviewed heads and exact enrollment
IDs accepted as safe. It is private to the verifier. Normal sync, a timestamp,
a later roster supplied by the affected keys or a device vote cannot advance
it. If an earlier compromise comes to light, move the boundary back and
recheck. This can stop future access. It cannot recall data already read.

### Dates and historical events

Record membership by the exact enrollment and removal events. A viewer
can verify “this key was a member at roster revision R”. For display,
**Removal first seen** is the local time this viewer first verified the
removal. Leave it blank if unknown. Avoid “belonged until” because clients
can learn of the same removal at different times.

The signer chooses [NIP-01 `created_at`](https://github.com/nostr-protocol/nips/blob/master/01.md).
An attacker can sign an old-looking event today. Even a verified
[NIP-03 timestamp](https://github.com/nostr-protocol/nips/blob/master/03.md)
on the event ID covers a hash that excludes the signature. It cannot show
when the key signed or who controlled it. No timestamp service is required.

- Preserve previously verified events as history. If a viewer needs to
  show prior verification, keep a private record of the signed event and
  the roster evidence used at the time. This never restores current rights.
- A newly received old-looking statement from a removed or quarantined key
  gets no active trust. A late enrollment must pass the same ancestry and
  checkpoint checks as every other enrollment. An early date grants no exception.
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

Self-withdrawal sits outside the roster's `prev` history. Require a distinct
authorized add ID and a fresh matching acceptance to rejoin. Never infer
causal order from `revoked_at`. Keep ambiguous legacy evidence pending
for review. A key cannot withdraw someone else's acceptance.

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
witnesses and conflicts. Accepting adds a private association and preserves
the old history. Recheck the new profile directly before sharing.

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

In the [signed removal example](../ts/tests/identityRemoval.test.ts), A
enrolls R and the viewer verifies both. A then adds B and B adds C. R adds
D and removes A. Quarantine B and C automatically. R was independently
verified, so R and D keep their grants. Even if B backdates another
enrollment to before the checkpoint, it gains no authority.

Also test a repeated UUID with another founder, a replayed acceptance after
re-enrollment and a revoked admin's concurrent grant followed by a merge.
None authorizes a key. Five devices repeating Bea's claim still represent
one witness. A crawler quoting her supplies no firsthand evidence.

This draft adds verification rules, `attest` and `identity_attestation`.
It does not change deployed roster, social-memory or group behavior.
