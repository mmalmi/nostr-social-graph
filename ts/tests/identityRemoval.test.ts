import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import {
  buildIdentityKeyAcceptanceDraft,
  buildIdentityRosterOpDraft,
  identityKey,
  parseIdentityKeyAcceptanceEvent,
  parseIdentityRosterOpEvent,
  projectIdentityRoster,
} from '../src/identityGraph';

// Executable example for the identity continuity draft. This history has one
// enrollment per key. A general verifier must resolve each signer at its parents.
const identity = 'af2fa79d-dad8-4394-90ca-8b2f48fa26d1';
const keys = {
  A: generateSecretKey(), R: generateSecretKey(), B: generateSecretKey(),
  C: generateSecretKey(), D: generateSecretKey(),
};
type Device = keyof typeof keys;

function enroll(from: Device, to: Device, createdAt: number, parent?: string, purpose = 'app') {
  const signerPubkey = getPublicKey(keys[from]);
  const pubkey = getPublicKey(keys[to]);
  const add = finalizeEvent(buildIdentityRosterOpDraft({
    identity, signerPubkey, createdAt, parents: parent ? [parent] : [],
    op: { op: 'add_key', key: identityKey(pubkey, { addedAt: createdAt, purposes: [purpose], capabilities: ['admin'] }) },
  }), keys[from]);
  const acceptance = finalizeEvent(buildIdentityKeyAcceptanceDraft({
    identity, signerPubkey: pubkey, acceptedAt: createdAt, purposes: [purpose], rosterOpId: add.id,
  }), keys[to]);
  expect(verifyEvent(structuredClone(add))).toBe(true);
  expect(verifyEvent(structuredClone(acceptance))).toBe(true);
  const ack = parseIdentityKeyAcceptanceEvent(acceptance).content;
  expect(ack.rosterOpId).toBe(add.id);
  expect(parseIdentityRosterOpEvent(add).content.op).toMatchObject({ key: { pubkey: ack.keyPubkey } });
  return { add, acceptance };
}

function remove(signer: Device, target: Device, createdAt: number, parent: string) {
  const event = finalizeEvent(buildIdentityRosterOpDraft({
    identity, signerPubkey: getPublicKey(keys[signer]), createdAt, parents: [parent],
    op: { op: 'tombstone_key', pubkey: getPublicKey(keys[target]) },
  }), keys[signer]);
  expect(verifyEvent(structuredClone(event))).toBe(true);
  return event;
}

// Model history reachability only. The caller supplies verified operations
// from one pinned profile. Missing parents cannot be treated as a clean cut.
function ancestors(head: string, events: Event[]) {
  const ops = new Map(events.map(event => [event.id, parseIdentityRosterOpEvent(event).content]));
  const pending = [head];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    const op = ops.get(id);
    if (!op) throw new Error('incomplete history');
    seen.add(id);
    pending.push(...(op.parents ?? []));
  }
  return seen;
}

const a = enroll('A', 'A', 10);
const r = enroll('A', 'R', 20, a.add.id);
const d = enroll('R', 'D', 30, r.add.id);
const removal = remove('R', 'A', 60, d.add.id);
// A signs on the old branch after removal. B and C claim early dates.
const b = enroll('A', 'B', 12, d.add.id);
const c = enroll('B', 'C', 13, b.add.id);
const fork = [a.add, r.add, d.add, b.add, c.add, removal];

// Test-only decision for a single uncontested lineage. The signer may be
// several approval edges away from the target. A history parent is not an edge.
function review(event: Event, checked: string[], devices = [a, r, d]) {
  const { op } = parseIdentityRosterOpEvent(event).content;
  if (op.op !== 'tombstone_key') throw new Error('expected a removal');
  if (op.pubkey === event.pubkey) return 'self';
  const byKey = new Map(devices.map(x => [x.acceptance.pubkey, x.add]));
  const path = new Set<string>();
  let key = event.pubkey;
  while (key !== op.pubkey) {
    const add = byKey.get(key);
    if (!add || path.has(key)) return 'pending';
    if (checked.includes(add.id)) return 'independent';
    path.add(key);
    key = add.pubkey;
  }
  return 'contested';
}

function activeKeys(events: Event[]) {
  const roster = projectIdentityRoster(identity, events.map(parseIdentityRosterOpEvent));
  expect(roster.rejectedOpIds).toEqual([]);
  return new Set(Object.keys(roster.activeKeys));
}

// Neither arrival order nor created_at settles concurrent removals. A prior
// decision here is a separate, verified local record from an earlier review.
function mutual(events: Event[], prior?: string) {
  const [first, second] = events;
  for (const [event, other] of [[first, second], [second, first]]) {
    const { op } = parseIdentityRosterOpEvent(event).content;
    if (op.op !== 'tombstone_key' || op.pubkey !== other.pubkey) throw new Error('not mutual');
    const history = ancestors(event.id, [a.add, r.add, d.add, ...events]);
    if (history.has(other.id)) throw new Error('not concurrent');
  }
  return events.find(event => event.id === prior)?.id ?? 'contested';
}

describe('removal from an identity', () => {
  it('can trace an enrollment through just the immediate parent of each signed change', () => {
    const chain = [a.add, r.add, d.add, removal];
    expect(chain.map(event => parseIdentityRosterOpEvent(event).content.parents ?? []))
      .toEqual([[], [a.add.id], [r.add.id], [d.add.id]]);
    expect(ancestors(removal.id, chain)).toEqual(new Set(chain.map(event => event.id)));
  });

  it('lets the founder retire without the observer checking every replacement', () => {
    const retire = remove('A', 'A', 25, r.add.id);
    expect(review(retire, [a.add.id])).toBe('self');
    expect(activeKeys([a.add, r.add, retire])).toEqual(new Set([r.acceptance.pubkey]));
    expect(ancestors(retire.id, [retire, r.add, a.add])).toContain(r.add.id);
  });

  it('contests a direct or indirect descendant unilaterally removing its approver', () => {
    expect(review(removal, [a.add.id])).toBe('contested');
    expect(review(remove('D', 'A', 40, d.add.id), [a.add.id])).toBe('contested');
    expect(review(removal, [a.add.id, r.add.id])).toBe('independent');
    // Private trust affects a local pause, not the signed grants.
    expect(activeKeys([a.add, r.add, d.add, removal])).toEqual(new Set([r.acceptance.pubkey, d.acceptance.pubkey]));
  });

  it('can verify a previously checked backup admin and the fresh device it enrolled', () => {
    const backup = enroll('A', 'R', 20, a.add.id, 'recovery');
    const restored = enroll('R', 'D', 30, backup.add.id);
    const lost = remove('R', 'A', 40, restored.add.id);
    expect(parseIdentityKeyAcceptanceEvent(backup.acceptance).content.purposes).toEqual(['recovery']);
    expect(review(lost, [a.add.id, backup.add.id], [a, backup, restored])).toBe('independent');
    expect(activeKeys([a.add, backup.add, restored.add, lost]))
      .toEqual(new Set([backup.acceptance.pubkey, restored.acceptance.pubkey]));
  });

  it('records visible, unconfirmed descendants as explicit removals after a review', () => {
    const visibleB = enroll('A', 'B', 35, d.add.id);
    const visibleC = enroll('B', 'C', 40, visibleB.add.id);
    const retired = remove('A', 'A', 45, visibleC.add.id);
    const removeC = remove('R', 'C', 50, retired.id);
    const removeB = remove('R', 'B', 55, removeC.id);
    const confirm = remove('R', 'A', 60, removeB.id);
    const prefix = [a.add, r.add, d.add, visibleB.add, visibleC.add, retired];
    expect(activeKeys(prefix)).toContain(visibleC.acceptance.pubkey);
    const reviewed = [...prefix, removeC, removeB, confirm];
    expect(ancestors(confirm.id, reviewed)).toEqual(new Set(reviewed.map(e => e.id)));
    expect(activeKeys(reviewed.reverse())).toEqual(new Set([r.acceptance.pubkey, d.acceptance.pubkey]));
  });

  it('isolates a hidden chain even when the removed founder backdates it', () => {
    expect(b.add.created_at).toBeLessThan(r.add.created_at);
    for (const events of [fork, [...fork].reverse()]) {
      const kept = ancestors(removal.id, events);
      const hidden = [...ancestors(c.add.id, events)].filter(id => !kept.has(id));
      expect(new Set(hidden)).toEqual(new Set([b.add.id, c.add.id]));
      expect(kept).toContain(d.add.id);
    }
    expect(() => ancestors(removal.id, [a.add, removal])).toThrow('incomplete history');
  });

  it('detects an old fork without discarding the checked replacement', () => {
    const stale = enroll('A', 'B', 11, a.add.id);
    const kept = ancestors(removal.id, [a.add, r.add, d.add, stale.add, removal]);
    expect(stale.add.pubkey).toBe(a.add.pubkey);
    expect(kept).not.toContain(stale.add.id);
    expect(kept).toContain(r.add.id);
  });

  it('handles mutual removals in both arrival orders, including an old-looking counter-removal', () => {
    const counter = remove('A', 'R', 15, d.add.id);
    for (const events of [[removal, counter], [counter, removal]]) {
      expect(mutual(events)).toBe('contested');
      expect(mutual(events, removal.id)).toBe(removal.id);
      expect(mutual(events, counter.id)).toBe(counter.id);
    }
  });
});
