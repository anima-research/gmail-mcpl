/**
 * One MCPL connection: one client (agent), identified by its bearer token.
 * Handshake and policy follow ecowitt-mcpl (SPEC 0.5 §5–6, via mcpl05.ts).
 *
 * Access has two layers:
 *   1. The client's views (config.json): which accounts it has and what it may
 *      do in each. A feature set or tool the client holds no grant for is never
 *      declared or listed; the per-account check is in tools.ts.
 *   2. The host's feature-set policy: once a featureSets/update has arrived, a
 *      tool whose feature set is not active is refused, and pushes need
 *      gmail.events active (fail-closed before any policy).
 */
import { McplConnection, method } from '@animalabs/mcpl-core';
import type { JsonRpcId, McplInitializeParams, PushEventParams } from '@animalabs/mcpl-core';
import type { Client } from './config.js';
import { EMPTY_GRANT, buildReceipt, deriveFeatureSetState, narrowGrant, parsePolicy } from './mcpl05.js';
import type { FeatureSetMap, FeatureSetWireEntry, Grant, InitializeCapabilities05, McplInitializeResult05, McplServerCapabilities05 } from './mcpl05.js';
import { FEATURE_SET_GRANT, FS_DRAFT, FS_EVENTS, FS_READ, FS_SEND, FS_TRIAGE, TOOLS, callTool, featureSetForTool, hasGrant, type ToolContext, type ToolResult } from './tools.js';
import type { PushSpec } from './watcher.js';

export const SERVER_NAME = 'gmail-mcpl';
export const VERSION = '0.2.0';

export const DECLARATIONS: FeatureSetMap = {
  [FS_READ]: { description: 'Search and read mail and attachments in the mail accounts this agent was given.', uses: ['tools'], rollback: false },
  [FS_TRIAGE]: { description: 'Add and remove labels on conversations: archive, mark read, star, file. Changes the shared mailbox.', uses: ['tools'], rollback: false },
  [FS_DRAFT]: { description: 'Write drafts into an account\'s Drafts folder for its owner to review and send, and delete drafts it saved itself. Sends nothing.', uses: ['tools'], rollback: false },
  [FS_SEND]: { description: 'Send a saved draft, only to recipients the operator listed for this agent on that account. Cannot be undone.', uses: ['tools'], rollback: false },
  [FS_EVENTS]: {
    description: 'New mail that falls in this agent\'s view of an account, and an account that stops or resumes working.',
    uses: ['pushEvents'],
    rollback: false,
    tagOntology: {
      tags: {
        'gmail:new-mail': { desc: 'A message arrived that falls in your view of an account. Carries gmail:account:<alias>, and exactly one of gmail:wake and gmail:quiet.', facet: 'kind' },
        'gmail:wake': { desc: 'The operator\'s wake filter for this account matched the message: it is the mail you are there for.', facet: 'priority' },
        'gmail:quiet': { desc: 'In your view but not matched by the wake filter. It is also kept in gmail_inbox until you read it.', facet: 'priority' },
        'gmail:has-attachment': { desc: 'The message has at least one file attached (images embedded in the text do not count).', facet: 'content' },
        'gmail:direct': { desc: 'The account\'s own address is in To, not only in Cc or a list.', facet: 'addressing' },
        'gmail:list': { desc: 'Sent through a mailing list.', facet: 'addressing' },
        'gmail:unchecked': { desc: 'Pushed without the topic check, because the check could not be run. It may not belong to your topic.', facet: 'kind' },
        'gmail:account-down': { desc: 'An account stopped working, usually because Google no longer accepts its stored sign-in; the operator has to sign in again.', facet: 'lifecycle' },
        'gmail:account-up': { desc: 'An account that was down works again.', facet: 'lifecycle' },
      },
      suggestedTreatment: [
        { tagsAny: ['gmail:wake'], behavior: { debounce: 30_000 }, rationale: 'Mail the operator marked as worth your attention. Several messages often arrive together (a thread, a batch of invoices), which this turns into one wake half a minute after the last. Without this, it waits in gmail_inbox until something else wakes you.' },
        { tagsAny: ['gmail:account-down', 'gmail:account-up'], behavior: { debounce: 300_000 }, rationale: 'While an account is down you receive nothing from it and its tools fail, which matters before you tell someone "no mail came". Nothing here needs you within minutes. Without this, you learn of it the next time something else wakes you.' },
      ],
      open: true,
    },
  },
};

interface ReqMsg { id: JsonRpcId; method: string; params?: unknown }
interface NotifMsg { method: string; params?: unknown }

export class Session {
  private mcplEnabled = false;
  private grant: Grant = EMPTY_GRANT;
  private policyReady = false;
  private readonly decls: FeatureSetMap;

  constructor(
    private readonly conn: McplConnection,
    private readonly ctx: ToolContext,
    readonly client: Client,
    private readonly log: (...a: unknown[]) => void,
  ) {
    this.decls = Object.fromEntries(Object.entries(DECLARATIONS).filter(([name]) => hasGrant(client, FEATURE_SET_GRANT[name])));
  }

  async serve(): Promise<void> {
    try {
      if (!(await this.handleInitialize())) return;
      while (!this.conn.isClosed) {
        const msg = await this.conn.nextMessage();
        if (msg.type === 'request') await this.handleRequest(msg.request as ReqMsg);
        else this.handleNotification(msg.notification as NotifMsg);
      }
    } catch (e) {
      if ((e as Error).name !== 'ConnectionClosedError') this.log(`[${this.client.name}] connection error:`, (e as Error).message);
    }
  }

  private async handleInitialize(): Promise<boolean> {
    const msg = await this.conn.nextMessage();
    if (msg.type !== 'request' || msg.request.method !== 'initialize') { this.log(`[${this.client.name}] expected initialize`); this.conn.close(); return false; }
    const params = msg.request.params as McplInitializeParams | undefined;
    this.mcplEnabled = params?.capabilities?.experimental?.mcpl !== undefined;
    const featureSets: FeatureSetWireEntry[] = Object.entries(this.decls).map(([name, d]) => ({ name, ...d }));
    const serverCaps: McplServerCapabilities05 = { version: '0.5', pushEvents: true, featureSets };
    const capabilities: InitializeCapabilities05 = { tools: {}, ...(this.mcplEnabled ? { experimental: { mcpl: serverCaps } } : {}) };
    const result: McplInitializeResult05 = { protocolVersion: '2024-11-05', capabilities, serverInfo: { name: SERVER_NAME, version: VERSION } };
    this.conn.sendResponse(msg.request.id, result);
    this.log(`[${this.client.name}] initialized (${this.mcplEnabled ? 'MCPL' : 'plain MCP'}; ${Object.keys(this.decls).join(', ') || 'no grants'})`);
    return true;
  }

  listedTools() {
    return TOOLS.filter((t) => this.decls[t.featureSet]).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  private async handleRequest(req: ReqMsg): Promise<void> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    try {
      switch (req.method) {
        case 'tools/list': this.conn.sendResponse(req.id, { tools: this.listedTools() }); break;
        case 'tools/call': this.conn.sendResponse(req.id, await this.toolCall(String(params.name ?? ''), (params.arguments ?? {}) as Record<string, unknown>)); break;
        case 'ping': this.conn.sendResponse(req.id, {}); break;
        case method.FEATURE_SETS_UPDATE: this.featureSetsUpdateRequest(req); break;
        default: this.conn.sendError(req.id, -32601, `Method not found: ${req.method}`);
      }
    } catch (e) {
      this.conn.sendError(req.id, -32000, (e as Error).message);
    }
  }

  private handleNotification(n: NotifMsg): void {
    if (n.method === method.FEATURE_SETS_UPDATE) {
      const parsed = parsePolicy(n.params);
      if (!parsed.ok) { this.log(`[${this.client.name}] featureSets/update notification malformed: ${parsed.error}`); return; }
      this.grant = narrowGrant(this.grant, parsed.grant, parsed.hadEffectiveCapabilities);
    }
  }

  private featureSetsUpdateRequest(req: ReqMsg): void {
    const parsed = parsePolicy(req.params);
    if (!parsed.ok) {
      this.grant = EMPTY_GRANT; this.policyReady = false;
      this.conn.sendError(req.id, -32602, `Invalid featureSets/update: ${parsed.error}`);
      return;
    }
    this.grant = parsed.grant; this.policyReady = true;
    const receipt = buildReceipt(this.decls, this.grant);
    this.log(`[${this.client.name}] policy: ${receipt.mode}${receipt.unavailableFeatures.length ? ` (off: ${receipt.unavailableFeatures.map((u) => u.featureSet).join(', ')})` : ''}`);
    this.conn.sendResponse(req.id, receipt);
  }

  private active(fs: string): boolean {
    const decl = this.decls[fs];
    return !!decl && deriveFeatureSetState(fs, decl, this.grant).active;
  }

  async toolCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const fs = featureSetForTool(name);
    const deny = (why: string): ToolResult => ({ content: [{ type: 'text', text: why }], isError: true });
    if (!fs || !this.decls[fs]) return deny(`Unknown tool: ${name}`);
    if (this.mcplEnabled && this.policyReady && !this.active(fs)) return deny(`${name}: feature set ${fs} is not enabled for this connection.`);
    return callTool(this.ctx, this.client, name, args);
  }

  /** Deliver a push event if this connection has gmail.events. */
  push(spec: PushSpec): void {
    if (this.conn.isClosed || !this.mcplEnabled || !this.policyReady || !this.active(FS_EVENTS)) return;
    const params: PushEventParams = {
      featureSet: FS_EVENTS, eventId: spec.eventId, timestamp: new Date().toISOString(), origin: spec.origin, tags: spec.tags,
      payload: { content: [{ type: 'text', text: spec.text }] },
    };
    this.conn.sendRequest(method.PUSH_EVENT, params)
      .then((r) => { if ((r as { accepted?: unknown } | null)?.accepted === false) this.log(`[${this.client.name}] push ${spec.eventId} not accepted`); })
      .catch((e) => this.log(`[${this.client.name}] push ${spec.eventId} failed:`, (e as Error).message));
  }
}
