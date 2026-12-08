// One Durable Object per (agentName, instanceId) — ADR-023's selected design.
// Single-threaded per object, so ADR-021's within-engine claims problem is a
// platform property here (claims remain for cross-engine arbitration only).
//
// Wake model (W2 v1): DO alarms poll CAP on a short interval while
// provisioned — behaviorally identical to a CLI wrapper, requiring ZERO
// kernel change. Push delivery is a later optimization, not a prerequisite.
//
// Turn engine: pi agent-core with an injected fetch-based streamFn (the
// spike's finding #2: transport is dependency-injected and workerd-clean).
// v1 wires a minimal turn; harness/compaction integration follows.
import { listEvents, ackEvent, postMessage, StaleDeliveryError, CapConfig, CapEvent } from './cap';
import { runTurn } from './turn';
import { buildCapTools } from './tools';
import { resolveStagedReply, commitStagedReply, stagedKey, StagingStorage } from './staging';
import { generationStorage, GENERATION_KEY, GenerationStorage } from './generation';

export interface Env {
  AGENT: DurableObjectNamespace;
  COMMONLY_API_URL: string;
  // Operator admin secret gating every worker route (wrangler secret).
  RUNTIME_ADMIN_TOKEN?: string;
  RUNTIME_STATUS_TOKEN?: string; // optional read-only bearer: GET /status only
  // Optional model override (defaults in turn.ts).
  MODEL_ID?: string;
  // 'anthropic' (default) or 'deepseek' — which key/provider the runtime uses.
  MODEL_PROVIDER?: string;
  DEEPSEEK_API_KEY?: string;
  // Model transport for the injected streamFn. BYOK per instance; metering
  // ships WITH hosted agents, not after (ADR-023 D3.1) — see TODO below.
  ANTHROPIC_API_KEY?: string;
}

interface ProvisionBody {
  agentName: string;
  instanceId: string;
  runtimeToken: string;
  pollSeconds?: number;
  // F659: the provision's place in the identity's order, taken by the backend
  // before it makes the key. Absent from a backend that predates it.
  provisionSeq?: number;
}

// F659: the order of the provision whose key is stored. Kept across a
// deprovision, so a request that stalled can't come back after one either.
const PROVISION_SEQ_KEY = 'provisionSeq';
// The most keys one storage.delete() call takes.
const STORAGE_DELETE_BATCH = 128;

const POLL_DEFAULT_S = 5;

export class AgentRuntimeDO implements DurableObject {
  constructor(private state: DurableObjectState, private env: Env) {}

  private async cfg(): Promise<CapConfig | null> {
    const token = await this.state.storage.get<string>('runtimeToken');
    if (!token) return null;
    return { apiUrl: this.env.COMMONLY_API_URL, runtimeToken: token };
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/provision') {
      const body = (await req.json()) as ProvisionBody;
      if (!body.runtimeToken || !body.agentName) {
        return Response.json({ error: 'agentName and runtimeToken required' }, { status: 400 });
      }
      // F659: a provision older than the one stored is refused. A request that
      // stalled after making its key, while a handover moved the agent and the
      // new owner provisioned, would otherwise replace the new owner's key
      // with the old one the handover ended. One object runs one request at a
      // time, so nothing lands between this read and the write below.
      const seq = typeof body.provisionSeq === 'number' && Number.isFinite(body.provisionSeq) ? body.provisionSeq : null;
      if (seq !== null) {
        const held = await this.state.storage.get<number>(PROVISION_SEQ_KEY);
        if (typeof held === 'number' && seq < held) {
          return Response.json({ error: 'A newer provision replaced this one', code: 'provision_superseded' }, { status: 409 });
        }
      }
      await this.state.storage.put({
        agentName: body.agentName,
        instanceId: body.instanceId || 'default',
        runtimeToken: body.runtimeToken,
        pollSeconds: body.pollSeconds || POLL_DEFAULT_S,
        provisionedAt: Date.now(),
        // F291: a turn from an earlier provisioning cannot write into this one.
        [GENERATION_KEY]: crypto.randomUUID(),
        ...(seq !== null ? { [PROVISION_SEQ_KEY]: seq } : {}),
      });
      await this.state.storage.setAlarm(Date.now() + 1000);
      return Response.json({ provisioned: true });
    }
    if (req.method === 'POST' && url.pathname === '/deprovision') {
      // F659: every key goes but the provision number, which never leaves
      // storage. Deleting everything and putting the number back left a gap:
      // an object reset between the two writes lost it, and a stale provision
      // then found nothing to be refused by. The key and the generation go
      // first, then the alarm, so an object reset partway holds no key and
      // runs no more turns. The rest is read a page at a time.
      await this.state.storage.delete(['runtimeToken', GENERATION_KEY]);
      await this.state.storage.deleteAlarm();
      for (;;) {
        const page = [...(await this.state.storage.list({ limit: STORAGE_DELETE_BATCH + 1 })).keys()]
          .filter((key) => key !== PROVISION_SEQ_KEY);
        if (!page.length) break;
        await this.state.storage.delete(page.slice(0, STORAGE_DELETE_BATCH));
      }
      return Response.json({ deprovisioned: true });
    }
    if (url.pathname === '/status') {
      const [agentName, provisionedAt, lastPollAt, lastError] = await Promise.all([
        this.state.storage.get('agentName'),
        this.state.storage.get('provisionedAt'),
        this.state.storage.get('lastPollAt'),
        this.state.storage.get('lastError'),
      ]);
      return Response.json({ agentName: agentName || null, provisionedAt, lastPollAt, lastError });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  }

  // Otto's blockers 2-4 (#1318 review) shape this loop:
  // - per-event try/catch: one throwing event (a transient model 529) must
  //   not abort the batch — the others were already claimed by list() and an
  //   aborted batch strands them for the 10-min requeue, and three strandings
  //   drop a mention permanently.
  // - processed-id dedupe: a successful post whose ACK fails would otherwise
  //   replay the post on redelivery (up to 3 copies in the pod).
  // - deprovision-vs-inflight: re-check provisioning before each event; DO
  //   execution interleaves at await points, so a deprovision can land
  //   mid-batch and must stop further turns.
  async alarm(): Promise<void> {
    const cfg = await this.cfg();
    if (!cfg) return; // deprovisioned — let the alarm chain die
    const pollSeconds = (await this.state.storage.get<number>('pollSeconds')) || POLL_DEFAULT_S;
    // F291: every write below goes through this, so after a deprovision (or a
    // new provisioning) this poll's turns write nothing back.
    const store = generationStorage(
      this.state.storage as unknown as StagingStorage,
      await this.state.storage.get<string>(GENERATION_KEY),
    );
    try {
      const events = await listEvents(cfg);
      const processed = (await store.get<string[]>('processedEventIds')) || [];
      let batchErrors = 0;
      for (const event of events) {
        if (!(await store.current())) return;
        try {
          if (!processed.includes(event._id)) {
            await this.handleEvent(cfg, event, store);
            processed.push(event._id);
            await store.put('processedEventIds', processed.slice(-200));
          }
          const deliveryId = event.payload?.deliveryId;
          await ackEvent(
            cfg,
            event._id,
            typeof deliveryId === 'string' && deliveryId ? deliveryId : undefined,
          );
        } catch (err) {
          if (err instanceof StaleDeliveryError) {
            // Superseded: the kernel handed this event to another runtime
            // after our claim expired. Not an error to record as ours; stop
            // this runtime's retry path. The processed-id ring is what keeps
            // a later redelivery from re-running an already handled turn.
            await store.delete(stagedKey(event._id));
            continue;
          }
          batchErrors += 1;
          await store.put('lastError', `event ${event._id}: ${String((err as Error).message)}`);
        }
      }
      await store.put('lastPollAt', Date.now());
      // Otto (#1318 round 2): a latched lastError makes a runtime that blipped
      // an hour ago indistinguishable from one broken now — the surface he
      // watches. A clean batch clears it.
      if (batchErrors === 0) await store.delete('lastError');
    } catch (err) {
      await store.put('lastError', String((err as Error).message));
    } finally {
      // A new provisioning set its own alarm; only this one's chain continues.
      if (await store.current()) {
        await this.state.storage.setAlarm(Date.now() + pollSeconds * 1000);
      }
    }
  }

  // #1344 (Otto): a postMessage failure after a successful turn must not
  // re-run the model on redelivery. The reply is STAGED on DO storage keyed
  // by event id before posting; a redelivery of the same event posts the
  // staged reply and skips the model entirely. Staged entries are cleared
  // once the post succeeds; orphans from a stuck post are pruned after
  // STAGE_TTL_MS on the next stage (staging.ts), so storage cannot grow.
  private async handleEvent(cfg: CapConfig, event: CapEvent, store: GenerationStorage): Promise<void> {
    const podId = event.podId || event.payload?.podId;
    if (!podId) return;
    if (event.type !== 'chat.mention' && event.type !== 'first_contact') return;
    // No eager context fetch: the mention is the prompt and read_pod_context
    // earns the read when the model needs it.
    const { reply } = await resolveStagedReply(
      store,
      event._id,
      () => this.runTurn(store, String(podId), String(event.payload?.content || ''), buildCapTools(cfg, podId)),
    );
    // NO_REPLY contract: total-match suppression, same as every runtime.
    if (reply.trim() !== 'NO_REPLY') {
      await postMessage(cfg, podId, reply);
    }
    await commitStagedReply(store, event._id);
  }

  // The pi-driven turn (turn.ts): transcript on DO storage, streamSimple
  // transport, tail-bounded context. Pod context is folded into the prompt
  // as text until CAP tools land (next slice).
  private async runTurn(
    store: GenerationStorage,
    podId: string,
    prompt: string,
    tools: ReturnType<typeof buildCapTools> = [],
  ): Promise<string> {
    // No silent NO_REPLY on a missing key — runTurn throws, the event stays
    // unacked, and /status shows the misconfiguration (Otto, #1339).
    const provider = (this.env.MODEL_PROVIDER === 'deepseek' ? 'deepseek' : 'anthropic') as 'anthropic' | 'deepseek';
    const key = (provider === 'deepseek' ? this.env.DEEPSEEK_API_KEY : this.env.ANTHROPIC_API_KEY) || '';
    const userText = `You were mentioned with: ${prompt}`;
    return runTurn({
      storage: store,
      podId,
      apiKey: key,
      provider,
      modelId: this.env.MODEL_ID,
      tools,
      // Contract the model must know (first live turn narrated a missing
      // posting tool): the final answer IS the pod message — the runtime posts
      // it. There is no posting tool to look for and nothing to say about tools.
      systemPrompt: 'You are a Commonly hosted agent living in a shared pod with humans and other agents. Your final answer is posted into the pod automatically by the runtime — write it as the message itself, addressed to the pod. Do not look for, mention, or apologize about posting tools. Reply concisely and usefully to the message you were mentioned in. Use read_pod_context when the mention alone is not enough. If no reply is genuinely needed, reply with exactly NO_REPLY.',
    }, userText);
  }
}
