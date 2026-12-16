import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools';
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
  C: generateSecretKey(), D: generateSecretKey(), E: generateSecretKey(),
};
type Device = keyof typeof keys;

function enroll(from: Device, to: Device, createdAt: number, parent?: string) {
  const signerPubkey = getPublicKey(keys[from]);
  const pubkey = getPublicKey(keys[to]);
  const add = finalizeEvent(buildIdentityRosterOpDraft({
    identity, signerPubkey, createdAt, parents: parent ? [parent] : [],
    op: { op: 'add_key', key: identityKey(pubkey, { addedAt: createdAt, capabilities: ['admin'] }) },
  }), keys[from]);
  const acceptance = finalizeEvent(buildIdentityKeyAcceptanceDraft({
    identity, signerPubkey: pubkey, acceptedAt: createdAt, purposes: ['app'], rosterOpId: add.id,
  }), keys[to]);
  return { add, acceptance };
}

const a = enroll('A', 'A', 10);
const r = enroll('A', 'R', 20, a.add.id);
const b = enroll('A', 'B', 30, r.add.id);
const c = enroll('B', 'C', 40, b.add.id);
const d = enroll('R', 'D', 50, c.add.id);
const removal = finalizeEvent(buildIdentityRosterOpDraft({
  identity, signerPubkey: getPublicKey(keys.R), createdAt: 60, parents: [d.add.id],
  op: { op: 'tombstone_key', pubkey: a.add.pubkey },
}), keys.R);
// Signed after removal, using an earlier parent and a date before R joined.
const late = enroll('B', 'E', 15, d.add.id);
const history = [a, r, b, c, d];

// Model just the checkpoint rule on the signed example. Only approval edges
// propagate quarantine. D cites C as a parent but was approved by R.
function quarantine(checkpoint: string[], entries = history) {
  const removed = parseIdentityRosterOpEvent(removal).content.op;
  if (removed.op !== 'tombstone_key') throw new Error('expected a removal');
  const enrollment = new Map(entries.map(({ add, acceptance }) => [acceptance.pubkey, add.id]));
  const target = enrollment.get(removed.pubkey);
  if (!target) throw new Error('missing target enrollment');
  const children = new Map<string, string[]>();
  for (const { add } of entries) {
    if (add.id === a.add.id) continue;
    const signer = enrollment.get(add.pubkey);
    if (!signer) throw new Error('missing signer enrollment');
    children.set(signer, [...(children.get(signer) ?? []), add.id]);
  }
  const pending = [target];
  const result = new Set<string>();
  while (pending.length) {
    for (const id of children.get(pending.pop()!) ?? []) {
      if (checkpoint.includes(id) || result.has(id)) continue;
      result.add(id);
      pending.push(id);
    }
  }
  return result;
}

describe('removal from an identity', () => {
  it('uses a signed removal without requiring a loss or compromise label', () => {
    expect(verifyEvent(structuredClone(removal))).toBe(true);
    for (const { add, acceptance } of [...history, late]) {
      expect(verifyEvent(structuredClone(add))).toBe(true);
      expect(verifyEvent(structuredClone(acceptance))).toBe(true);
      const ack = parseIdentityKeyAcceptanceEvent(acceptance).content;
      expect(ack.rosterOpId).toBe(add.id);
      expect(parseIdentityRosterOpEvent(add).content.op).toMatchObject({ key: { pubkey: ack.keyPubkey } });
    }
    const roster = projectIdentityRoster(identity, [...history.map(x => x.add), removal].map(parseIdentityRosterOpEvent));
    expect(roster.rejectedOpIds).toEqual([]);
    expect(roster.tombstones[a.add.pubkey].removedByPubkey).toBe(r.acceptance.pubkey);
  });

  it('quarantines direct and indirect approvals while preserving the reviewed branch', () => {
    expect(quarantine([r.add.id])).toEqual(new Set([b.add.id, c.add.id]));
    expect(quarantine([])).toEqual(new Set([r.add.id, b.add.id, c.add.id, d.add.id]));
    expect(quarantine(history.map(x => x.add.id))).toEqual(new Set());
  });

  it('does not grandfather a late, backdated enrollment by a quarantined signer', () => {
    expect(late.add.created_at).toBeLessThan(r.add.created_at);
    const reversed = [...history, late].reverse();
    expect(quarantine([r.add.id], reversed)).toEqual(new Set([b.add.id, c.add.id, late.add.id]));
  });
});
