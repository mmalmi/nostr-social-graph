/** Signed, private-by-transport group rosters. Never publish the inner events. */
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js';
import { type Event, type EventTemplate, verifyEvent } from 'nostr-tools/pure';

import { FACT_OP_KIND } from './factEvents.js';

export { EpochKey, openDelivery, wrapDelivery, type GroupSigner } from './groupSharing.js';

export interface Roster {
  /** All active keys, including admins. */
  readonly members: readonly string[];
  readonly admins: readonly string[];
  /** A permanent admin selected at creation. Omit for a group of peers. */
  readonly owner?: string;
}

export interface Revision extends Roster {
  readonly id: string;
  readonly parents: readonly string[];
  readonly depth: number;
  /** SHA-256 of a fresh 32-byte key, absent for membership-only groups. */
  readonly epoch?: string;
}

function checkHex(value: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid group identifier');
}

function sortedUnique(values: readonly string[]): string[] {
  const sorted = [...values].sort();
  if (new Set(sorted).size !== values.length) throw new Error('Duplicate group entry');
  return sorted;
}

function normalize(roster: Roster): Roster {
  const members = sortedUnique(roster.members);
  const admins = sortedUnique(roster.admins);
  for (const key of members) {
    checkHex(key);
    schnorr.utils.lift_x(BigInt('0x' + key));
  }
  const keys = new Set(members);
  if (!admins.length || admins.some(key => !keys.has(key))) throw new Error('Invalid group admins');
  if (roster.owner !== undefined && !admins.includes(roster.owner)) throw new Error('Owner must be an admin');
  return { members, admins, owner: roster.owner };
}

function draft(
  subject: string,
  roster: Roster,
  parents: string[],
  created_at: number,
  epoch?: string,
): EventTemplate {
  if (!Number.isSafeInteger(created_at) || created_at < 0) throw new Error('Invalid group timestamp');
  if (!/^group:[0-9a-f]{64}$/.test(subject)) throw new Error('Invalid group subject');
  parents.forEach(checkHex);
  if (epoch !== undefined) checkHex(epoch);
  const tags = [
    ['i', subject, 'subject'],
    ['type', 'group_roster_v1'],
    ...parents.map(id => ['e', id, '', 'replace']),
    ...roster.members.map(key => ['member', key]),
    ...roster.admins.map(key => ['admin', key]),
  ];
  if (roster.owner !== undefined) tags.push(['owner', roster.owner]);
  if (epoch !== undefined) tags.push(['epoch', epoch]);
  return { kind: FACT_OP_KIND, tags, content: '', created_at };
}

/** Sign this with an admin (the owner if present). Pin the resulting event ID. */
export function genesisDraft(roster: Roster, createdAt: number, epoch?: string): EventTemplate {
  return draft('group:' + bytesToHex(randomBytes(32)), normalize(roster), [], createdAt, epoch);
}

function parse(input: Event) {
  // Copy only wire fields. nostr-tools caches signature verification on mutable events.
  const { id, pubkey, created_at, kind, content, sig } = input;
  const event: Event = { id, pubkey, created_at, kind, content, sig, tags: input.tags.map(tag => [...tag]) };
  if (kind !== FACT_OP_KIND || content !== '' || !verifyEvent(event)) throw new Error('Invalid group event');
  const values = (name: string) => event.tags.filter(tag => tag[0] === name).map(tag => tag[1]);
  const subject = values('i')[0];
  const roster = normalize({ members: values('member'), admins: values('admin'), owner: values('owner')[0] });
  const parents = sortedUnique(values('e'));
  const epoch = values('epoch')[0];
  if (JSON.stringify(event.tags) !== JSON.stringify(draft(subject, roster, parents, created_at, epoch).tags))
    throw new Error('Noncanonical group tags');
  return { event, subject, roster, parents, epoch };
}

type Node = { event: Event; revision: Revision };

/** Replay signed events in parent-first order. Persist all branches, including conflicts. */
export class Group {
  readonly #genesis: string;
  readonly #subject: string;
  readonly #nodes = new Map<string, Node>();
  readonly #heads = new Set<string>();
  readonly #epochs = new Set<string>();

  constructor(genesis: Event, pinnedId: string) {
    const parsed = parse(genesis);
    const { event, parents, roster, subject } = parsed;
    if (
      event.id !== pinnedId ||
      parents.length ||
      !roster.admins.includes(event.pubkey) ||
      (roster.owner !== undefined && roster.owner !== event.pubkey)
    )
      throw new Error('Untrusted group genesis');
    this.#genesis = pinnedId;
    this.#subject = subject;
    this.#insert(parsed, 0);
  }

  get id(): string {
    return this.#genesis;
  }
  get heads(): string[] {
    return [...this.#heads].sort();
  }

  /** Throws on concurrent changes, including changes by a formerly trusted admin. */
  get current(): Revision {
    if (this.#heads.size !== 1) throw new Error('Unresolved group conflict');
    return this.#nodes.get(this.heads[0])!.revision;
  }

  event(id: string): Event {
    const node = this.#nodes.get(id);
    if (!node) throw new Error('Unknown group revision');
    return structuredClone(node.event);
  }

  /** Supply the exact heads reviewed. Multiple heads require an explicit merged roster. */
  draft(expectedHeads: readonly string[], roster: Roster, createdAt: number, epoch?: string): EventTemplate {
    const parents = sortedUnique(expectedHeads);
    if (JSON.stringify(parents) !== JSON.stringify(this.heads)) throw new Error('Stale group heads');
    const next = normalize(roster);
    this.#validate(parents, next, epoch);
    return draft(this.#subject, next, parents, createdAt, epoch);
  }

  /** Returns false for a duplicate. Missing parents must be fetched and applied first. */
  apply(input: Event): boolean {
    const parsed = parse(input);
    const { event, parents, roster, subject, epoch } = parsed;
    if (this.#nodes.has(event.id)) return false;
    if (subject !== this.#subject || !parents.length) throw new Error('Wrong group');
    const depth = this.#validate(parents, roster, epoch, event.pubkey);
    this.#insert(parsed, depth);
    return true;
  }

  #validate(parents: string[], roster: Roster, epoch?: string, signer?: string): number {
    let depth = 0;
    for (const id of parents) {
      const parent = this.#nodes.get(id)?.revision;
      if (!parent) throw new Error('Missing group parent ' + id);
      if (signer !== undefined && !parent.admins.includes(signer))
        throw new Error('Unauthorized group signer');
      if (parent.owner !== roster.owner) throw new Error('Group owner is permanent');
      if ((epoch === undefined) !== (parent.epoch === undefined))
        throw new Error('Cannot change group encryption mode');
      depth = Math.max(depth, parent.depth + 1);
    }
    // A repeat on independent branches must still surface as a conflict in either arrival order.
    if (epoch !== undefined && this.#epochs.has(epoch)) {
      const pending = new Set(parents);
      for (const id of pending) {
        const node = this.#nodes.get(id)!.revision;
        if (node.epoch === epoch) throw new Error('Reused group epoch');
        node.parents.forEach(parent => pending.add(parent));
      }
    }
    return depth;
  }

  #insert({ event, roster, parents, epoch }: ReturnType<typeof parse>, depth: number) {
    const revision = Object.freeze({
      ...roster,
      id: event.id,
      depth,
      epoch,
      parents: Object.freeze(parents),
      members: Object.freeze(roster.members),
      admins: Object.freeze(roster.admins),
    });
    this.#nodes.set(event.id, { event, revision });
    for (const id of parents) this.#heads.delete(id);
    this.#heads.add(event.id);
    if (epoch !== undefined) this.#epochs.add(epoch);
  }
}
