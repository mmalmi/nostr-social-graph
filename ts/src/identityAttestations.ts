/** Identity continuity v1. A verified signature authenticates the signer only.
 * Check issuer authority and device eligibility against separately pinned histories. */
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js';
import { type Event, type EventTemplate, verifyEvent } from 'nostr-tools/pure';
import { FACT_OP_KIND } from './factEvents.js';

export interface IdentitySubject {
  id: string;
  genesis: string;
}
export interface AttestationIssuer extends IdentitySubject {
  add: string;
  acceptance: string;
}
export type IdentityAttribute =
  ['name' | 'device' | 'not_device', string] | ['member_of' | 'same_person', string, string];
export type IdentityStatement =
  | { op: 'assert'; attribute: IdentityAttribute; issuer?: AttestationIssuer }
  | { op: 'dispute'; target: string; issuer?: AttestationIssuer }
  | { op: 'withdraw'; target: string; issuer?: never };

export interface IdentityClaim {
  event: Event;
  attribute: IdentityAttribute;
  issuer?: AttestationIssuer;
  disputes: { event: Event; issuer?: AttestationIssuer }[];
  withdrawn: boolean;
}

const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hasText = (value: string) => /[^\p{White_Space}\uFEFF]/u.test(value);

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid identity attestation');
}

function decode(tags: string[][]): { subject: IdentitySubject; statement: IdentityStatement } | undefined {
  const fields = new Map<string, string[]>();
  const indexes = new Set<string>();
  for (const [key, ...values] of tags) {
    if ((key === 'i' || key === 'p') && values.length === 1) {
      const index = key + ':' + values[0];
      check(!indexes.has(index) && (key === 'p' ? hex.test(values[0]) : hasText(values[0])));
      indexes.add(index);
    } else {
      check(key && !fields.has(key));
      fields.set(key, values);
    }
  }
  function take(key: string, count?: number) {
    const values = fields.get(key);
    check(values && (count === undefined || values.length === count));
    fields.delete(key);
    return values;
  }
  check(take('type', 1)[0] === 'identity_attestation');
  if (take('schema', 1)[0] !== '1') return;
  const [id, marker] = take('i', 2);
  const [genesis] = take('subject_genesis', 1);
  check(marker === 'subject' && uuid.test(id) && hex.test(genesis));
  const subject = { id, genesis };
  const [op] = take('op', 1);
  let issuer: AttestationIssuer | undefined;
  if (fields.has('issuer')) {
    const [id, genesis, add, acceptance] = take('issuer', 4);
    check(op !== 'withdraw' && uuid.test(id) && [genesis, add, acceptance].every((v) => hex.test(v)));
    issuer = { id, genesis, add, acceptance };
  }
  if (op === 'assert') {
    const attr = take('attribute');
    check(/^[0-9a-f]{32}$/.test(take('client_nonce', 1)[0]) && !fields.size && attr.length);
    const [kind, value, root] = attr;
    switch (kind) {
      case 'name':
        check(attr.length === 2 && hasText(value));
        break;
      case 'device':
      case 'not_device':
        check(attr.length === 2 && hex.test(value));
        break;
      case 'member_of':
      case 'same_person':
        check(attr.length === 3 && uuid.test(value) && hex.test(root));
        break;
      default:
        return;
    }
    return { subject, statement: { op, attribute: attr as IdentityAttribute, issuer } };
  }
  const [target, relay, link] = take('e', 3);
  check(!fields.size && hex.test(target) && relay === '');
  if (op === 'withdraw' && link === 'replace') return { subject, statement: { op, target } };
  check(op === 'dispute' && link === 'dispute');
  return { subject, statement: { op, target, issuer } };
}

export function buildIdentityAttestationDraft(
  subject: IdentitySubject,
  statement: IdentityStatement,
  createdAt = Math.floor(Date.now() / 1000),
): EventTemplate {
  const { op, issuer } = statement;
  const tags = [['i', subject.id, 'subject']];
  if (op === 'assert') {
    tags.push(['attribute', ...statement.attribute], ['client_nonce', bytesToHex(randomBytes(16))]);
  } else {
    tags.push(['e', statement.target, '', op === 'withdraw' ? 'replace' : 'dispute']);
  }
  if (issuer) tags.push(['issuer', issuer.id, issuer.genesis, issuer.add, issuer.acceptance]);
  tags.push(['op', op], ['schema', '1'], ['subject_genesis', subject.genesis], ['type', 'identity_attestation']);
  check(Number.isSafeInteger(createdAt) && createdAt >= 0 && decode(tags));
  return { kind: FACT_OP_KIND, created_at: createdAt, content: '', tags };
}

/** Unknown schemas and attributes have no v1 meaning. Malformed or forged records throw. */
export function parseIdentityAttestation(input: Event) {
  const { id, kind, created_at, pubkey, sig, content, tags } = input;
  check(
    kind === FACT_OP_KIND &&
      content === '' &&
      Number.isSafeInteger(created_at) &&
      created_at >= 0 &&
      hex.test(id) &&
      hex.test(pubkey) &&
      /^[0-9a-f]{128}$/.test(sig) &&
      Array.isArray(tags) &&
      tags.every((t) => Array.isArray(t) && t.every((s) => typeof s === 'string')),
  );
  // Drop unsigned fields including nostr-tools' cached verification flag.
  const event = { id, kind, created_at, pubkey, sig, content, tags: tags.map((t) => [...t]) };
  check(verifyEvent(event));
  const decoded = decode(event.tags);
  if (decoded) return { event, ...decoded };
}

/** Project a single pinned subject from the union of saved and incoming evidence.
 * Keep pending links for the next projection. Dates never decide which claims survive. */
export function projectIdentityAttestations(profile: IdentitySubject, events: readonly Event[]) {
  const claims = new Map<string, IdentityClaim>();
  const links: { event: Event; statement: Exclude<IdentityStatement, { op: 'assert' }> }[] = [];
  const seen = new Set<string>();
  for (const input of events) {
    const parsed = parseIdentityAttestation(input);
    if (!parsed) continue;
    const { subject, statement, event } = parsed;
    check(subject.id === profile.id && subject.genesis === profile.genesis);
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    if (statement.op === 'assert') {
      claims.set(event.id, {
        event,
        attribute: statement.attribute,
        issuer: statement.issuer,
        disputes: [],
        withdrawn: false,
      });
    } else links.push({ event, statement });
  }
  const pending: Event[] = [],
    invalidLinks: Event[] = [];
  for (const { event, statement } of links) {
    const claim = claims.get(statement.target);
    if (!claim) (seen.has(statement.target) ? invalidLinks : pending).push(event);
    else if (statement.op === 'dispute') claim.disputes.push({ event, issuer: statement.issuer });
    else if (event.pubkey === claim.event.pubkey) claim.withdrawn = true;
    else invalidLinks.push(event);
  }
  return { claims: [...claims.values()], pending, invalidLinks };
}
