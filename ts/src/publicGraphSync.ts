import { verifyEvent, warmupVerifier } from 'nostr-pubsub/verify';
import type { Event } from 'nostr-tools/pure';
import { SocialGraph } from './SocialGraph.js';
import { fromBinary } from './SocialGraphBinary.js';
import { checkMobileGraphCoverage, openGraphSnapshot, mobileGraphFile, MOBILE_GRAPH_MAX_BYTES, type GraphSnapshotOptions } from './hashtreeSnapshot.js';
import { Negentropy, NegentropyStorageVector } from './vendor/negentropy.js';

export interface GraphSyncStats {
  sentBytes: number; receivedBytes: number; receivedEvents: number;
  appliedEvents: number; batches: number;
  /** Always zero: public graph catch-up requires NIP-77. Kept for compatibility. */
  fallbackBatches: number;
  elapsedMs: number; limited: boolean; failedRelays: number; completedAuthors: number;
}
export interface GraphSyncOptions {
  graph: SocialGraph;
  relays: string[];
  authors?: string[];
  signal?: AbortSignal;
  maxAuthors?: number;
  maxBytes?: number;
  timeoutMs?: number;
  maxDurationMs?: number;
  onChange?: () => void;
  onEvent?: (event:Event) => void;
  /** Injection for Node and deterministic protocol tests. */
  webSocket?: typeof WebSocket;
}
type RevisionHeader = Pick<Event, 'pubkey' | 'kind' | 'created_at'>;

// Remember only signature-verified obsolete metadata. A fresh graph starts with its own cache.
const obsoleteRevisions = new WeakMap<SocialGraph, Map<string, RevisionHeader>>();
const MAX_OBSOLETE_REVISIONS = 2048;

function supersededByGraph(graph: SocialGraph, id: string, header: RevisionHeader): boolean {
  const timestamp = header.kind === 3
    ? graph.getFollowListCreatedAt(header.pubkey)
    : graph.getMuteListCreatedAt(header.pubkey);
  if (timestamp !== header.created_at) return timestamp !== undefined && timestamp > header.created_at;
  // Timestamp-only rows can still acquire their signed winner at the same time.
  const winner = graph.getListRevision(header.pubkey, header.kind);
  return winner !== undefined && winner.id < id;
}

function rememberObsolete(graph: SocialGraph, event: Event): void {
  if (!supersededByGraph(graph, event.id, event)) return;
  let records = obsoleteRevisions.get(graph);
  if (!records) {
    records = new Map();
    obsoleteRevisions.set(graph, records);
  }
  if (records.size >= MAX_OBSOLETE_REVISIONS) {
    const oldest = records.keys().next();
    if (!oldest.done) records.delete(oldest.value);
  }
  const { pubkey, kind, created_at } = event;
  records.set(event.id, { pubkey, kind, created_at });
}

const hex = /^[0-9a-f]{64}$/;
const nonLowerHex = /[^0-9a-f]/;
const textEncoder = new TextEncoder();
const bytes = (s:string) => textEncoder.encode(s).byteLength;
const isLowerHex64 = (s: string): boolean => s.length === 64 && !nonLowerHex.test(s);
const bounded = (n:number, min:number, max:number) => {
  if (!Number.isInteger(n) || n<min || n>max) throw new RangeError('Invalid graph sync budget');
  return n;
};
export function graphSyncAuthors(graph:SocialGraph):string[] {
  const graphAny = graph as any;
  const ids = graphAny.ids;
  const usersByFollowDistance: Map<number, Set<number>> = graphAny.usersByFollowDistance;
  const followDistanceByUser = graphAny.followDistanceByUser;
  const denseStrs: readonly (string | undefined)[] | null = ids.denseStrings ?? null;
  const distances = Array.from(usersByFollowDistance.keys()).sort((a, b) => a - b);
  const out: string[] = [];

  // Public identities only; private contact node IDs never leave this adapter.
  let splitIdx = 0;
  for (; splitIdx < distances.length && distances[splitIdx] < 1000; splitIdx++) {
    const users = usersByFollowDistance.get(distances[splitIdx]);
    if (!users || !users.size) continue;
    const bucket: string[] = [];
    for (const id of users) {
      const key = denseStrs !== null ? denseStrs[id] : ids.getStr(id);
      if (key !== undefined && isLowerHex64(key)) bucket.push(key);
    }
    if (bucket.length > 1) bucket.sort();
    for (let i = 0; i < bucket.length; i++) out.push(bucket[i]);
  }

  // Distance 1000 merges unreachable IDs with any exact distance-1000 bucket.
  const unreachable: string[] = [];
  const denseDist: Int32Array | null = followDistanceByUser.denseArray ?? null;
  if (denseStrs !== null && denseDist !== null) {
    const dLen = denseDist.length;
    for (let id = 0; id < denseStrs.length; id++) {
      const key = denseStrs[id];
      if (key === undefined) continue;
      const d = id < dLen ? denseDist[id] : -1;
      if ((d === -1 || d === 1000) && isLowerHex64(key)) unreachable.push(key);
    }
  } else {
    for (const [id, key] of ids) {
      const d = followDistanceByUser.get(id);
      if ((d === undefined || d === 1000) && isLowerHex64(key)) unreachable.push(key);
    }
  }
  if (unreachable.length > 1) unreachable.sort();
  for (let i = 0; i < unreachable.length; i++) out.push(unreachable[i]);

  for (; splitIdx < distances.length; splitIdx++) {
    const dist = distances[splitIdx];
    if (dist === 1000) continue;
    const users = usersByFollowDistance.get(dist);
    if (!users || !users.size) continue;
    const bucket: string[] = [];
    for (const id of users) {
      const key = denseStrs !== null ? denseStrs[id] : ids.getStr(id);
      if (key !== undefined && isLowerHex64(key)) bucket.push(key);
    }
    if (bucket.length > 1) bucket.sort();
    for (let i = 0; i < bucket.length; i++) out.push(bucket[i]);
  }

  return out;
}

/** Optional NIP-77 catch-up. Only verified winning public lists alter this graph.
 * Failed reconciliation skips the relay; ordinary queries fetch exact missing IDs only.
 * No snapshots are downloaded and no local records are uploaded or deleted.
 * A fulfilled call can be budget-limited; inspect stats and schedule later work.
 */
export async function syncGraphLists(options:GraphSyncOptions):Promise<GraphSyncStats> {
  const started = performance.now();
  const stats:GraphSyncStats={sentBytes:0,receivedBytes:0,receivedEvents:0,appliedEvents:0,batches:0,fallbackBatches:0,elapsedMs:0,limited:false,failedRelays:0,completedAuthors:0};
  const maxAuthors=bounded(options.maxAuthors??500,1,50000), maxBytes=bounded(options.maxBytes??2*1024*1024,1024,32*1024*1024);
  const timeout=bounded(options.timeoutMs??15000,100,60000);
  const allAuthors=[...new Set(options.authors??graphSyncAuthors(options.graph))].filter(x=>hex.test(x));
  const authors=allAuthors.slice(0,maxAuthors);
  const overallDeadline=Date.now()+bounded(options.maxDurationMs??30000,100,120000);
  const Socket=options.webSocket??globalThis.WebSocket;
  if (!Socket) throw new Error('WebSocket is unavailable');
  const verifierReady = warmupVerifier().catch(() => false);
  let serial=0;
  const abort=()=>options.signal?.throwIfAborted();
  try {
    for(const url of [...new Set(options.relays)].slice(0,3)) {
      abort(); if(stats.limited)break;
      if(Date.now()>=overallDeadline){stats.limited=true;break;}
      const parsed=new URL(url);
      if(parsed.protocol!=='wss:' && !(parsed.protocol==='ws:' && ['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)))throw new Error('Graph sync requires a secure relay');
      const socket=new Socket(url);
      let terminal:Error|undefined, waiting:(()=>void)|undefined;
      const queue:unknown[][]=[];
      const fail=(error:Error)=>{terminal=error;waiting?.();};
      const cancel=()=>{fail(new Error('Graph sync aborted'));socket.close();};
      options.signal?.addEventListener('abort',cancel,{once:true});
      socket.onmessage=message=>{
        if(typeof message.data!=='string')return fail(new Error('Unexpected graph sync frame'));
        stats.receivedBytes+=bytes(message.data);
        if(stats.sentBytes+stats.receivedBytes>maxBytes || message.data.length>512*1024 || queue.length>=512){stats.limited=true;fail(new Error('Graph sync budget reached'));socket.close();return;}
        try{const value=JSON.parse(message.data);if(Array.isArray(value))queue.push(value);waiting?.();}catch{fail(new Error('Invalid relay frame'));}
      };
      socket.onerror=()=>fail(new Error('Graph relay connection failed'));
      socket.onclose=()=>fail(new Error('Graph relay disconnected'));
      const send=(value:unknown[])=>{
        abort();const raw=JSON.stringify(value),size=bytes(raw);
        if(stats.sentBytes+stats.receivedBytes+size>maxBytes){stats.limited=true;throw new Error('Graph sync budget reached');}
        stats.sentBytes+=size;socket.send(raw);
      };
      const next=async(deadline:number):Promise<unknown[]>=>{
        for(;;){abort();if(terminal)throw terminal;if(Date.now()>=overallDeadline)throw new Error('Graph pass timed out');if(queue.length)return queue.shift()!;
          const remaining=Math.min(deadline,overallDeadline)-Date.now();if(remaining<=0)throw new Error('Graph relay timed out');
          await new Promise<void>(resolve=>{const timer=setTimeout(()=>{waiting=undefined;resolve();},remaining);waiting=()=>{clearTimeout(timer);waiting=undefined;resolve();};});
        }
      };
      try {
        await Promise.all([
          verifierReady,
          new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Graph relay connect timeout')),Math.min(timeout,Math.max(1,overallDeadline-Date.now())));socket.onopen=()=>{clearTimeout(timer);waiting=undefined;resolve();};waiting=()=>{clearTimeout(timer);waiting=undefined;reject(terminal??new Error('Graph relay unavailable'));};}),
        ]);
        for(let offset=0;offset<authors.length;offset+=256){
          const batch=authors.slice(offset,offset+256), allowed=new Set(batch), filter={kinds:[3,10000],authors:batch};
          const storage=new NegentropyStorageVector();
          for(const author of batch)for(const kind of [3,10000] as const){
            const revision=options.graph.getListRevision(author,kind);
            if(revision?.complete && hex.test(revision.id))storage.insert(revision.created_at,revision.id);
          }
          storage.seal();const ne=new Negentropy(storage,16384), id=`g${++serial}`;
          const needed=new Set<string>();
          send(['NEG-OPEN',id,filter,await ne.initiate()]);
          const deadline=Date.now()+timeout;
          let rounds=0;
          for(;;){
            const frame=await next(deadline);if(frame[1]!==id)continue;
            if(frame[0]==='NEG-ERR')throw new Error('Graph reconciliation rejected');
            if(frame[0]!=='NEG-MSG' || typeof frame[2]!=='string')continue;
            if(++rounds>64)throw new Error('Graph reconciliation round limit');
            if(!/^(?:[0-9a-f]{2})+$/.test(frame[2]) || frame[2].length>65536)throw new Error('Invalid reconciliation message');
            const [reply,,need]=await ne.reconcile(frame[2]);
            for(const eventId of need){if(hex.test(eventId))needed.add(eventId);}
            if(needed.size>2048){stats.limited=true;throw new Error('Too many graph revisions');}
            if(reply===null)break;
            send(['NEG-MSG',id,reply]);
          }
          send(['NEG-CLOSE',id]);
          stats.batches++;
          // The relay may still have old winners, even after the next crawl. Recheck
          // the current revision so a restored or changed graph can still fetch the body.
          const obsolete = obsoleteRevisions.get(options.graph);
          if (obsolete) {
            for (const eventId of needed) {
              const header = obsolete.get(eventId);
              if (header && supersededByGraph(options.graph, eventId, header)) needed.delete(eventId);
            }
          }
          const requests=Array.from(needed).reduce<{ids:string[]}[]>((all,eventId,i)=>{if(i%64===0)all.push({ids:[]});all[all.length-1].ids.push(eventId);return all;},[]);
          for(const request of requests){
            const pending=new Set(request.ids);
            const req=`g${++serial}`;send(['REQ',req,request]);const until=Date.now()+timeout;
            for(;;){const frame=await next(until);if(frame[1]!==req)continue;
              if(frame[0]==='CLOSED')throw new Error('Graph event request rejected');
              if(frame[0]==='EOSE'){
                if(pending.size)throw new Error('Graph relay omitted requested revisions');
                break;
              }
              if(frame[0]!=='EVENT')continue;
              stats.receivedEvents++;
              const event=frame[2] as Event;
              if(!event||!allowed.has(event.pubkey)||![3,10000].includes(event.kind)||!Array.isArray(event.tags)||event.tags.length>20000||!needed.has(event.id))continue;
              // Verification can reject malformed fields by throwing.
              let applied=false;
              try{
                if(verifyEvent(event)){
                  // A verified stale revision satisfies the fetch even when a
                  // newer local list wins. Invalid or missing bodies do not.
                  pending.delete(event.id);
                  applied=options.graph.handleEvent(event,true);
                  if (!applied) rememberObsolete(options.graph, event);
                }
              }catch{/* invalid event */}
              if(applied){stats.appliedEvents++;options.onEvent?.(event);}
            }
            send(['CLOSE',req]);
          }
          stats.completedAuthors=Math.max(stats.completedAuthors,offset+batch.length);
        }
      }catch(error){if(options.signal?.aborted)throw error;stats.failedRelays++;/* try another configured relay within the same budget */}
      finally{options.signal?.removeEventListener('abort',cancel);socket.onclose=null;socket.onerror=null;socket.onmessage=null;socket.close();}
    }
  }finally{stats.limited ||= allAuthors.length>maxAuthors || Date.now()>=overallDeadline;stats.elapsedMs=performance.now()-started;if(stats.appliedEvents)options.onChange?.();}
  return stats;
}

export interface GraphSyncLifecycleOptions extends Omit<GraphSyncOptions,'graph'|'signal'|'authors'> {
  getGraph:()=>SocialGraph;
  intervalMs?:number;
  onError?:(error:unknown)=>void;
}
/** Active-tab catch-up. Each pass spends up to half its author budget on the
 * root and its direct follows, whose lists decide what a user sees, and the
 * rest on a sweep that continues outward. Caller persists onChange. */
export function startGraphSync(options:GraphSyncLifecycleOptions):()=>void {
  const interval=bounded(options.intervalMs??60*1000,1000,24*60*60*1000);
  let stopped=false, controller:AbortController|undefined, timer:ReturnType<typeof setTimeout>|undefined;
  let sweepRoot:string|undefined, nearOffset=0, farOffset=0;
  const active=()=>typeof document==='undefined'||!document.hidden;
  const window=(list:string[],offset:number,size:number)=>
    Array.from({length:Math.max(0,Math.min(size,list.length))},(_,i)=>list[(offset+i)%list.length]);
  const run=async()=>{
    if(stopped||controller||!active()||(typeof navigator!=='undefined'&&navigator.onLine===false))return;
    clearTimeout(timer);controller=new AbortController();
    try{
      const graph=options.getGraph(), authors=graphSyncAuthors(graph), count=options.maxAuthors??500;
      if(sweepRoot!==graph.getRoot()){sweepRoot=graph.getRoot();nearOffset=farOffset=0;}
      // Authors are ordered by distance, so the root and its follows come first.
      const split=count<2?0:authors.findIndex(author=>graph.getFollowDistance(author)>1);
      const near=authors.slice(0,split<0?authors.length:split), far=authors.slice(near.length);
      const nearBatch=window(near,nearOffset%=Math.max(1,near.length),Math.max(count>>1,count-far.length));
      const farBatch=window(far,farOffset%=Math.max(1,far.length),count-nearBatch.length);
      const result=await syncGraphLists({...options,graph,authors:[...nearBatch,...farBatch],signal:controller.signal});
      nearOffset+=Math.min(result.completedAuthors,nearBatch.length);
      farOffset+=Math.max(0,result.completedAuthors-nearBatch.length);
    }catch(error){if(!controller.signal.aborted)options.onError?.(error);}
    finally{controller=undefined;if(!stopped)timer=setTimeout(run,interval);}
  };
  const change=()=>{if(!active())controller?.abort();else void run();};
  globalThis.addEventListener?.('online',change);
  globalThis.document?.addEventListener('visibilitychange',change);
  void run();
  return()=>{stopped=true;clearTimeout(timer);controller?.abort();globalThis.removeEventListener?.('online',change);globalThis.document?.removeEventListener('visibilitychange',change);};
}

/** Fresh discovery bootstrap only. Caller decides whether local state is absent.
 * This unsigned projection is not evidence of an event signature or ownership.
 */
export async function loadGraphBootstrap(options:{root:string;url?:string;signal?:AbortSignal;maxBytes?:number;minUsers?:number;snapshot?:GraphSnapshotOptions}):Promise<SocialGraph> {
  if(!hex.test(options.root))throw new Error('Invalid public graph root');
  const maxBytes=bounded(options.maxBytes??MOBILE_GRAPH_MAX_BYTES,1024,MOBILE_GRAPH_MAX_BYTES);
  const timeout=AbortSignal.timeout(8000);
  const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
  let graph: SocialGraph;
  if (options.url !== undefined) {
    const data = await readCustomBootstrap(options.url, options.root, maxBytes, signal);
    graph = await SocialGraph.fromBinary(options.root, data);
    if (options.minUsers !== undefined) checkMobileGraphCoverage(graph.size().users, '', '', options.minUsers);
  } else {
    const snapshot = await openGraphSnapshot({...options.snapshot, signal});
    const data = await snapshot.readFile(mobileGraphFile(snapshot.manifest, options.root), {signal, maxBytes});
    graph = await fromBinary(options.root, data, true);
    checkMobileGraphCoverage(graph.size().users, snapshot.publisher, snapshot.treeName, options.minUsers);
  }
  const size=graph.size();
  if(!graph.getListRevision(options.root,3)&&!graph.getFollowedByUser(options.root).size)throw new Error('Graph bootstrap has no discovery root list');
  if(graph.getInternalData().ids.size>30000||size.users>30000||size.follows+size.mutes>180000)throw new Error('Graph bootstrap node limit');
  return graph;
}

async function readCustomBootstrap(urlString: string, root: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const url=new URL(urlString);
  url.searchParams.set('root',root);
  const response=await fetch(url,{credentials:'omit',signal});
  if(!response.ok||!response.body)throw new Error('Graph bootstrap unavailable');
  if(response.headers.get('x-graph-root')!==root)throw new Error('Graph bootstrap root mismatch');
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let length=0;
  try{for(;;){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>maxBytes)throw new Error('Graph bootstrap byte limit');chunks.push(value);}}
  catch(error){await reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
  const data=new Uint8Array(length);let offset=0;for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length;}
  return data;
}
