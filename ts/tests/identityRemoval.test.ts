import { randomBytes } from 'node:crypto';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import {
  buildIdentityKeyAcceptanceDraft,
  buildIdentityRosterOpDraft,
  identityKey,
  parseIdentityKeyAcceptanceEvent,
  parseIdentityRosterOpEvent,
  projectIdentityKeyAcceptances,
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

function enroll(from: Device, to: Device, createdAt: number, parent?: string, purpose = 'app', capabilities = ['admin']) {
  const signerPubkey = getPublicKey(keys[from]);
  const pubkey = getPublicKey(keys[to]);
  const add = finalizeEvent(buildIdentityRosterOpDraft({
    identity, signerPubkey, createdAt, parents: parent ? [parent] : [],
    op: { op: 'add_key', key: identityKey(pubkey, { addedAt: createdAt, purposes: [purpose], capabilities }) },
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

// The user has compared the two devices. The signed proof binds both
// enrollments even if a key later leaves and rejoins the same profile.
function checkDevice(signer: Device, checker: ReturnType<typeof enroll>, target: ReturnType<typeof enroll>) {
  return finalizeEvent({ kind: 7368, created_at: 52, content: '', tags: [
    ['i', identity, 'subject'], ['type', 'identity_attestation'], ['schema', '1'],
    ['op', 'assert'], ['subject_genesis', a.add.id],
    ['issuer', identity, a.add.id, checker.add.id, checker.acceptance.id],
    ['attribute', 'device', target.add.id], ['client_nonce', randomBytes(16).toString('hex')],
  ] }, keys[signer]);
}

// Inputs are the eligible enrollments after resolving the roster, direct
// confirmations in one checkpoint, and otherwise valid, unwithdrawn claims.
function independentCheck(target: typeof a, eligible: typeof a[], confirmed: string[], claims: Event[]) {
  if (!eligible.some(device => device.add.id === target.add.id)) return false;
  return eligible.some(checker => {
    if (!confirmed.includes(checker.add.id) || checker.add.id === target.add.id) return false;
    const matches = (claim: Event, tag: string[]) => {
      const found = claim.tags.filter(t => t[0] === tag[0]);
      return found.length === 1 && JSON.stringify(found[0]) === JSON.stringify(tag);
    };
    return claims.some(claim => verifyEvent(structuredClone(claim)) &&
      claim.pubkey === checker.acceptance.pubkey &&
      matches(claim, ['i', identity, 'subject']) && matches(claim, ['subject_genesis', a.add.id]) &&
      matches(claim, ['issuer', identity, a.add.id, checker.add.id, checker.acceptance.id]) &&
      matches(claim, ['attribute', 'device', target.add.id]));
  });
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

// Signed examples with a single add per signer. Recompute from the union of
// the saved history and the incoming evidence, including late branches.
function contestedKeys(events: Event[]) {
  const edges = events.flatMap(event => {
    const { op } = parseIdentityRosterOpEvent(event).content;
    return op.op === 'tombstone_key' && event.pubkey !== op.pubkey
      ? [{ id: event.id, from: event.pubkey, to: op.pubkey, past: ancestors(event.id, events) }] : [];
  });
  return new Set(edges.filter(edge => edges.some(other =>
    edge.from === other.to && edge.to === other.from &&
    !edge.past.has(other.id) && !other.past.has(edge.id),
  )).map(edge => edge.from));
}

// Local evidence only. In this example each key enrolled once. Check
// the original enrollment and deduplicate by its ID, even across forks.
function objectors(history: Event[], checked: typeof a[], target: Device) {
  const known = new Map(checked.map(device => [device.acceptance.pubkey, device.add.id]));
  const result = new Set<string>();
  for (const event of history) {
    const { op } = parseIdentityRosterOpEvent(event).content;
    if (op.op !== 'tombstone_key' || op.pubkey !== getPublicKey(keys[target])) continue;
    const id = known.get(event.pubkey);
    if (id && ancestors(event.id, history).has(id)) result.add(id);
  }
  return result;
}

function approvalsBeforeRemoval(signer: string, events: Event[]) {
  const removals = events.filter(event => {
    const { op } = parseIdentityRosterOpEvent(event).content;
    return op.op === 'tombstone_key' && op.pubkey === signer;
  });
  const external = removals.filter(event => event.pubkey !== signer);
  const cuts = (external.length ? external : removals).map(event => ancestors(event.id, events));
  return events.filter(event => event.pubkey === signer &&
    parseIdentityRosterOpEvent(event).content.op.op === 'add_key' &&
    cuts.every(past => past.has(event.id))).map(event => event.id);
}

describe('choosing a roster for the same profile', () => {
  it('lets a friend flag two lost enrollments without choosing a successor', () => {
    const friend = generateSecretKey();
    const subject = [['i', identity, 'subject'], ['subject_genesis', a.add.id]];
    const reports = [a, r].map(lost => finalizeEvent({
      kind: 7368, created_at: 70, content: '', tags: [...subject, ['type', 'identity_attestation'],
        ['schema', '1'], ['op', 'assert'], ['attribute', 'not_device', lost.add.id],
        ['client_nonce', randomBytes(16).toString('hex')]],
    }, friend));
    const flags = new Set(reports.map(report => {
      expect(verifyEvent(structuredClone(report))).toBe(true);
      expect(report.tags.flat()).not.toContain(d.acceptance.pubkey);
      return report.tags.find(t => t[0] === 'attribute')![2];
    }));
    expect(flags).toEqual(new Set([a.add.id, r.add.id]));
  });

  // A thief can produce a valid request and acceptance with a stolen key.
  const friend = generateSecretKey();
  const pin = { uuid: identity, founder: a.add.id, root: a.add.id };
  const subject = [['i', identity, 'subject'], ['subject_genesis', pin.founder]];
  function request(key: Uint8Array, previous = pin.root) {
    const event = finalizeEvent({
      kind: 7368, created_at: 71, content: '', tags: [...subject, ['type', 'identity_recovery'],
        ['schema', '1'], ['previous_root', previous], ['client_nonce', randomBytes(16).toString('hex')]],
    }, key);
    const ack = finalizeEvent(buildIdentityKeyAcceptanceDraft({
      identity, signerPubkey: event.pubkey, purposes: ['app'], rosterOpId: event.id, acceptedAt: 72,
    }), key);
    return { event, ack };
  }
  type Request = ReturnType<typeof request>;
  function witness(id: string, key = friend) {
    return finalizeEvent({
      kind: 7368, created_at: 73, content: '', tags: [...subject, ['type', 'identity_attestation'],
        ['schema', '1'], ['op', 'assert'], ['attribute', 'device', id],
        ['client_nonce', randomBytes(16).toString('hex')]],
    }, key);
  }

  // The caller supplies current witness claims and any known conflict.
  function reviewRequest(saved: typeof pin, proposal: Request, evidence: {
    witness?: Event; direct?: string; conflict?: boolean; approve?: string; history?: Request[];
  }) {
    const { event } = proposal;
    if (event.id === saved.root) return 'replay';
    const history = new Map(evidence.history?.map(item => [item.event.id, item]));
    let cursor = proposal;
    let previous;
    do {
      const { event: link, ack } = cursor;
      expect(verifyEvent(structuredClone(link)) && verifyEvent(structuredClone(ack))).toBe(true);
      const field = (name: string) => link.tags.find(t => t[0] === name)?.[1];
      if (field('i') !== saved.uuid || field('subject_genesis') !== saved.founder) return 'unrelated';
      const acceptance = parseIdentityKeyAcceptanceEvent(ack).content;
      if (acceptance.rosterOpId !== link.id || acceptance.keyPubkey !== link.pubkey ||
          acceptance.identity !== saved.uuid || acceptance.purposes.join() !== 'app') return 'invalid';
      previous = field('previous_root');
      if (previous === saved.root || previous === saved.founder) break;
      if (!previous) return 'invalid';
      const parent = history.get(previous);
      if (!parent) return 'pending';
      history.delete(previous);
      cursor = parent;
    } while (true);

    const w = evidence.witness;
    const vouched = w && verifyEvent(structuredClone(w)) && w.pubkey === getPublicKey(friend) &&
      [...subject, ['attribute', 'device', event.id]].every(tag =>
        w.tags.some(t => JSON.stringify(t) === JSON.stringify(tag)));
    if (evidence.direct !== event.id && (!vouched || evidence.conflict || previous !== saved.root)) {
      return 'check directly';
    }
    return evidence.approve === event.id ? { ...saved, root: event.id } : 'review';
  }

  const stolen = request(keys.A);
  const honest = request(keys.D);
  const id = honest.event.id;
  const continued = { ...pin, root: id };
  const verified = { witness: witness(id), approve: id };

  it('requires new evidence for a previously checked key even before theft reports arrive', () => {
    expect(reviewRequest(pin, stolen, { approve: stolen.event.id })).toBe('check directly');
    for (const old of [witness(d.add.id), witness(stolen.event.id), witness(id, keys.A)]) {
      expect(reviewRequest(pin, honest, { witness: old, approve: id })).toBe('check directly');
    }
    expect(reviewRequest(pin, honest, { witness: verified.witness })).toBe('review');
    expect(reviewRequest(pin, honest, { ...verified, conflict: true })).toBe('check directly');
    expect(reviewRequest(pin, honest, verified)).toEqual(continued);
    expect(reviewRequest(pin, { ...honest, ack: stolen.ack }, verified)).toBe('invalid');
    expect(reviewRequest({ ...pin, founder: b.add.id }, honest, verified)).toBe('unrelated');
  });

  it('allows a direct correction after accepting the wrong branch without automatic rollback', () => {
    const mistaken = { ...pin, root: stolen.event.id };
    expect(reviewRequest(mistaken, honest, verified)).toBe('check directly');
    expect(reviewRequest(mistaken, honest, { direct: id })).toBe('review');
    expect(reviewRequest(mistaken, honest, { direct: id, approve: id })).toEqual(continued);
    expect(reviewRequest(continued, honest, verified)).toBe('replay');
    expect(reviewRequest(continued, stolen, {
      witness: witness(stolen.event.id), approve: stolen.event.id,
    })).toBe('check directly');
  });

  it('checks skipped requests without granting the intermediate signer authority', () => {
    const next = request(generateSecretKey(), id);
    const direct = { direct: next.event.id, approve: next.event.id };
    expect(reviewRequest(pin, next, direct)).toBe('pending');
    expect(reviewRequest(pin, next, { ...direct, history: [{ ...honest, ack: stolen.ack }] })).toBe('invalid');
    expect(reviewRequest(pin, next, { ...direct, history: [honest] })).toEqual({ ...pin, root: next.event.id });
  });
});

describe('removal from an identity', () => {
  it('lets one directly checked admin remove two stolen admins until a counter-removal appears', () => {
    const first = remove('D', 'R', 40, d.add.id);
    const second = remove('D', 'A', 41, first.id);
    const history = [a.add, r.add, d.add, first, second];
    expect(review(first, [d.add.id])).toBe('independent');
    expect(review(second, [d.add.id])).toBe('independent');
    expect(contestedKeys(history).size).toBe(0);
    expect(activeKeys(history)).toEqual(new Set([d.acceptance.pubkey]));
    const counter = remove('R', 'D', 39, d.add.id);
    for (const events of [[...history, counter], [counter, ...history]]) {
      expect(contestedKeys(events)).toEqual(new Set([r.acceptance.pubkey, d.acceptance.pubkey]));
    }
  });

  it('lets a directly confirmed app check a laptop without admin or attest rights', () => {
    const tablet = enroll('A', 'C', 25, r.add.id, 'app', []);
    const laptop = enroll('A', 'B', 30, tablet.add.id, 'app', []);
    const claim = checkDevice('C', tablet, laptop);
    const active = [r, tablet, laptop];
    expect(independentCheck(laptop, active, [r.add.id], [claim])).toBe(false);
    expect(independentCheck(laptop, active, [tablet.add.id], [claim])).toBe(true);
    expect(independentCheck(laptop, active, [tablet.add.id], [checkDevice('B', tablet, laptop)])).toBe(false);
  });

  it('keeps a checked laptop after forced removal only while its separate proof survives', () => {
    const laptop = enroll('A', 'B', 30, r.add.id);
    const lost = remove('R', 'A', 50, laptop.add.id);
    const history = [a.add, r.add, laptop.add, lost];
    expect(approvalsBeforeRemoval(a.add.pubkey, history)).toContain(laptop.add.id);
    const claim = checkDevice('R', r, laptop);
    const confirmed = [r.add.id];
    expect(independentCheck(laptop, [r, laptop], confirmed, [])).toBe(false);
    expect(independentCheck(laptop, [r, laptop], confirmed, [claim])).toBe(true);
    expect(independentCheck(laptop, [laptop], confirmed, [claim])).toBe(false);
    expect(independentCheck(laptop, [r], confirmed, [claim])).toBe(false);
    const retiredTablet = remove('R', 'R', 80, lost.id);
    const newTablet = enroll('B', 'R', 90, retiredTablet.id);
    expect(independentCheck(laptop, [newTablet, laptop], [newTablet.add.id], [claim])).toBe(false);
    const retiredLaptop = remove('B', 'B', 80, lost.id);
    const newLaptop = enroll('R', 'B', 99, retiredLaptop.id);
    expect(independentCheck(newLaptop, [r, newLaptop], confirmed, [claim])).toBe(false);
  });

  it('does not let two unchecked admins rescue each other or extend a check to a third device', () => {
    const mutual = [checkDevice('C', c, b), checkDevice('B', b, c)];
    const eligible = [r, b, c];
    expect(independentCheck(b, eligible, [r.add.id], mutual)).toBe(false);
    expect(independentCheck(c, eligible, [r.add.id], mutual)).toBe(false);
    const checked = [...mutual, checkDevice('R', r, b)];
    expect(independentCheck(b, eligible, [r.add.id], checked)).toBe(true);
    expect(independentCheck(c, eligible, [r.add.id], checked)).toBe(false);
  });

  it('does not rescue an enrollment on an excluded fork even with a valid check', () => {
    const claim = checkDevice('R', r, b);
    for (const history of [fork, [...fork].reverse()]) {
      const kept = approvalsBeforeRemoval(a.add.pubkey, history);
      const eligible = [r, b].filter(enrollment => kept.includes(enrollment.add.id));
      expect(independentCheck(b, eligible, [r.add.id], [claim])).toBe(false);
    }
  });

  it('distinguishes keeping a laptop from approving its removal of the phone', () => {
    const laptop = enroll('A', 'B', 30, r.add.id);
    const claim = checkDevice('R', r, laptop);
    const checked = [a.add.id, r.add.id];
    expect(independentCheck(laptop, [r, laptop], checked, [claim])).toBe(true);
    const removesApprover = remove('B', 'A', 60, laptop.add.id);
    expect(review(removesApprover, checked, [a, r, laptop])).toBe('contested');
    expect(review(removesApprover, [...checked, laptop.add.id], [a, r, laptop])).toBe('independent');
  });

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

  it('contests both sides when a late counter-removal arrives after a saved removal', () => {
    const counter = remove('A', 'R', 15, d.add.id);
    for (const [saved, late] of [[removal, counter], [counter, removal]]) {
      const known = [a.add, r.add, d.add, saved];
      expect(contestedKeys(known).size).toBe(0);
      expect(contestedKeys([...known, late])).toEqual(new Set([removal.pubkey, counter.pubkey]));
    }
  });

  it('distinguishes two independent objections from several keys added by a stolen admin', () => {
    // At the last checkpoint A, R and D were checked individually. A later
    // enrolled B, which enrolled C. Neither new key was checked.
    const checked = [a, r, d];
    const againstR = remove('A', 'R', 40, c.add.id);
    const againstD = remove('A', 'D', 41, againstR.id);
    const events = [
      a.add, r.add, d.add, b.add, c.add, againstR, againstD,
      remove('B', 'R', 45, c.add.id), remove('C', 'R', 46, c.add.id),
      removal, remove('D', 'A', 50, d.add.id), removal, // replay
    ];
    for (const history of [events, [...events].reverse()]) {
      expect(objectors(history, checked, 'R')).toEqual(new Set([a.add.id]));
      expect(objectors(history, checked, 'A')).toEqual(new Set([r.add.id, d.add.id]));
      expect(objectors(history, [a], 'A')).toEqual(new Set());
      expect(contestedKeys(history)).toEqual(new Set([a, r, d].map(x => x.acceptance.pubkey)));
    }
  });

  it('can have two different two-of-three majorities at the same checkpoint', () => {
    const checked = [a, r, d];
    const history = [
      a.add, r.add, d.add,
      remove('A', 'R', 40, d.add.id), remove('D', 'R', 41, d.add.id),
      remove('A', 'D', 42, d.add.id), remove('R', 'D', 43, d.add.id),
    ];
    expect(objectors(history, checked, 'R')).toEqual(new Set([a.add.id, d.add.id]));
    expect(objectors(history, checked, 'D')).toEqual(new Set([a.add.id, r.add.id]));
    expect(contestedKeys(history)).toEqual(new Set([r.acceptance.pubkey, d.acceptance.pubkey]));
  });

  it('cannot protect a planted branch by adding a self-retirement', () => {
    const retire = remove('A', 'A', 14, c.add.id);
    const signer = a.add.pubkey;
    const prefix = [a.add, r.add, d.add, b.add, c.add, retire];
    expect(approvalsBeforeRemoval(signer, prefix)).toContain(b.add.id);
    for (const events of [[...prefix, removal], [removal, ...prefix.reverse()]]) {
      expect(new Set(approvalsBeforeRemoval(signer, events))).toEqual(new Set([a.add.id, r.add.id]));
    }
  });

  it('can check an exact add even when a future acceptance wins the generic projection', () => {
    const other = enroll('A', 'R', 2_000_000_000, a.add.id);
    for (const order of [[r, other], [other, r]]) {
      const proofs = order.map(({ acceptance }) => parseIdentityKeyAcceptanceEvent(acceptance));
      const key = r.acceptance.pubkey;
      expect(projectIdentityKeyAcceptances(identity, proofs).acceptedKeys[key].rosterOpId).toBe(other.add.id);
      const matches = proofs.filter(({ signerPubkey, content }) =>
        signerPubkey === key && content.keyPubkey === key && content.identity === identity &&
        content.rosterOpId === r.add.id && content.purposes.length === 1 && content.purposes[0] === 'app');
      expect(matches.map(proof => proof.acceptanceId)).toEqual([r.acceptance.id]);
    }
  });
});
