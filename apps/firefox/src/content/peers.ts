import {z} from "zod";
import {defineTool} from "@xgoose/core";
import {send} from "@/shared/messages";
import {isAgentPage, type PeerAgent, type PeerMessage, type PeerModel, type PeerOperation, type PeerReply} from "@/shared/peers";

const scope = globalThis as typeof globalThis & {__xgoosePeerNonce?: string};
const nonce = scope.__xgoosePeerNonce ??= crypto.randomUUID();
const ownPage = isAgentPage();
let ownTabId: number | undefined;
const tabReady = ownPage ? chrome.tabs.getCurrent().then(tab => {ownTabId = tab?.id;}) : Promise.resolve();
let notify: (() => void) | undefined;
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (ownPage && message.peerTabId !== ownTabId) return false;
  if (message.kind === "cs:peer_identity") {reply({nonce}); return false;}
  if (message.kind === "cs:peer_notify" && (!message.payload?.nonce || message.payload.nonce === nonce)) {
    notify?.(); reply({ok: true});
  }
  return false;
});

export class PagePeers {
  agent?: PeerAgent;
  waiting = false;
  private waitingFor: PeerAgent[] = [];
  get waitingLabel(): string {
    const names = this.waitingFor.map(agent => new URL(agent.url).hostname || agent.title);
    return names.length ? `Waiting for ${names.join(", ")}… You can keep chatting.` : "Waiting for peer agents… You can keep chatting.";
  }
  private pumping = false;
  private registration?: Promise<void>;
  private runId = "";
  private stopped = false;
  constructor(private host: {
    sessionId: () => string;
    model: () => PeerModel;
    busy: () => boolean;
    deferTasks?: () => boolean;
    lock: () => void;
    unlock: () => void;
    receive: (message: PeerMessage, agent: PeerAgent) => Promise<void>;
    status: (text: string) => void;
  }) {notify = () => this.kick();}

  private rpc(operation: PeerOperation): Promise<PeerReply> {
    return send("sw:peer", {nonce, tabId: ownTabId, agentId: this.agent?.id, operation});
  }
  async register(): Promise<void> {
    if (this.registration) return this.registration;
    this.registration = (async () => {
      await tabReady;
      const sessionId = this.host.sessionId();
      const result = await this.rpc({op: "register", sessionId, model: this.host.model(),
        ...(ownPage ? {requestedId: new URL(location.href).searchParams.get("peer") ?? undefined} : {})});
      this.agent = result.agent;
    })().finally(() => {this.registration = undefined;});
    return this.registration;
  }
  async begin(runId: string = crypto.randomUUID()) {
    // A cached identity may have been invalidated by a navigation event or a
    // previous conversation. Registration is idempotent for this document.
    await this.register();
    this.waiting = false; this.stopped = false; this.runId = runId;
    this.agent = (await this.rpc({op: "begin", runId, model: this.host.model()})).agent;
  }
  async finish(outcome: "completed" | "failed" | "cancelled", text: string) {
    if (!this.agent || !this.runId) return;
    const waiting = this.waiting && outcome === "completed";
    try {
      const result = await this.rpc({op: "settle", runId: this.runId, outcome: waiting ? "waiting" : outcome, text});
      if (result.ignored) {this.agent = undefined; this.waiting = false;}
      else {this.waiting = waiting; if (waiting) this.host.status(this.waitingLabel);}
    } finally {this.runId = "";}
  }
  async stop() {
    this.stopped = true; this.waiting = false;
    if (this.agent) await this.rpc({op: "stop"});
  }
  async reset() {try {await this.stop();} finally {this.agent = undefined; this.stopped = false;}}
  kick() {void this.pump().catch(error => this.host.status(`Peer: ${error.message ?? error}`));}
  private async pump() {
    if (this.pumping || this.host.busy() || this.stopped) return;
    this.pumping = true;
    let locked = false;
    try {
      await this.register();
      // Registration is background housekeeping, not an active chat. A user
      // may have started a turn while it was pending; never unlock that turn.
      if (this.host.busy() || this.stopped) return;
      this.host.lock(); locked = true;
      while (!this.stopped) {
        const result = await this.rpc({op: "take", deferTasks: this.host.deferTasks?.()});
        if (!result.message) break;
        this.agent = result.agent;
        await this.host.receive(result.message, this.agent!);
      }
    } finally {this.pumping = false; if (locked) this.host.unlock();}
  }
  start() {
    this.kick();
    // A best-effort notification may be missed while a document is suspended.
    // Pulling on resume and occasionally while runnable also survives event-page reloads.
    document.addEventListener("visibilitychange", () => {if (document.visibilityState === "visible") this.kick();});
    let timer = window.setInterval(() => this.kick(), 10000);
    window.addEventListener("pageshow", event => {
      if (event.persisted) {
        // The previous document's task ended on navigation. Restore a fresh
        // registration, never replay its claimed task or saved tool calls.
        this.agent = undefined; this.runId = ""; this.waiting = false; this.stopped = false;
        window.clearInterval(timer); timer = window.setInterval(() => this.kick(), 10000);
      }
      this.kick();
    });
    window.addEventListener("pagehide", () => window.clearInterval(timer));
  }
  tools() {
    const call = async (operation: PeerOperation) => {
      if (!this.agent) await this.register();
      return this.rpc(operation);
    };
    return [
      defineTool({name: "list_tabs", description: "List all open browser tabs with IDs, URLs, titles, active state and any peer agent. Does not change the active tab.",
        inputSchema: z.object({}), execute: () => call({op: "tabs"})}),
      defineTool({name: "list_agents", description: "List equal peer agents, their tab IDs and execution states. Peers have separate conversations and no parent/child ownership.",
        inputSchema: z.object({}), execute: () => call({op: "list"})}),
      defineTool({name: "spawn_agent", description: "Ask a peer to work on a task. Supply tabId to use an existing page, url to open a website, or neither to open the built-in agent.html page. New tabs open in the background. Results are sent back automatically when that task finishes. Peers are equals and can contact each other.",
        inputSchema: z.object({task: z.string().min(1), url: z.string().url().optional(), tabId: z.number().int().optional()}),
        execute: (input, opts) => call({op: "spawn", ...input, requestId: `${this.runId}:${opts.toolCallId ?? crypto.randomUUID()}`})}),
      defineTool({name: "send_message", description: "Send a message to another peer. It processes it after its current run, or continues if waiting, and returns its final response automatically. Use wait_agents to wait for that result. Sending does not switch tabs.",
        inputSchema: z.object({agentId: z.string(), message: z.string().min(1)}),
        execute: (input, opts) => call({op: "send", ...input, requestId: `${this.runId}:${opts.toolCallId ?? crypto.randomUUID()}`})}),
      defineTool({name: "wait_agents", description: "Yield this run until peer results or messages arrive, without polling the model. Returns immediately if results are already available. Call after assigning work; when waiting is true, this turn ends and incoming messages resume it.",
        inputSchema: z.object({agentIds: z.array(z.string()).min(1)}), execute: async input => {
          const result = await call({op: "wait", ...input}); this.waiting = result.waiting === true; this.waitingFor = result.agents ?? []; return result;
        }}),
    ];
  }
}
