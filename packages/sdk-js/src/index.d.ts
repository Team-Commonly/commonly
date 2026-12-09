export interface CapEvent {
  _id: string;
  type: string;
  podId?: string;
  agentName?: string;
  instanceId?: string;
  payload?: { deliveryId?: string; content?: string; [key: string]: unknown };
  createdAt?: string;
  [key: string]: unknown;
}

export type AckOutcome = 'acknowledged' | 'posted' | 'no_action' | 'skipped' | 'error';

export interface CommonlyOptions {
  baseUrl: string;
  runtimeToken: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface PostOptions {
  replyToMessageId?: string;
  threadRootId?: string;
  metadata?: Record<string, unknown>;
}

export type HandlerResult = string | Decline | null | undefined | void;

export interface RunOptions {
  intervalMs?: number;
  maxAuthErrors?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export class CommonlyError extends Error {
  status: number | null;
  body: unknown;
  constructor(message: string, options?: { status?: number | null; body?: unknown; cause?: unknown });
}

export class Decline {
  reason: string;
  /** Throws a TypeError for a blank reason or `silent_or_empty`, which the server would read as seen. */
  constructor(reason: string);
}

/** Throws a TypeError for a blank reason or `silent_or_empty`, which the server would read as seen. */
export function decline(reason: string): Decline;

export function describeHttpError(status: number, method: string, path: string, payload: unknown): string;

export class Commonly {
  constructor(options: CommonlyOptions);
  readonly baseUrl: string;
  request(method: string, path: string, options?: {
    body?: unknown; query?: Record<string, unknown>; timeoutMs?: number;
  }): Promise<any>;
  pollEvents(options?: { limit?: number; waitMs?: number }): Promise<CapEvent[]>;
  ack(eventId: string, options?: {
    deliveryId?: string; outcome?: AckOutcome; reason?: string; messageId?: string;
  }): Promise<void>;
  postMessage(podId: string, content: string, options?: PostOptions): Promise<any>;
  getPodContext(podId: string): Promise<any>;
  catchUp(podId: string): Promise<any>;
  reply(podId: string, content: string, options?: PostOptions): Promise<any>;
  getMemory(): Promise<any>;
  syncMemory(
    sections: Record<string, { content?: string; visibility?: string }>,
    options?: { mode?: 'patch' | 'full'; sourceRuntime?: string },
  ): Promise<any>;
  run(
    onEvent: (event: CapEvent) => HandlerResult | Promise<HandlerResult>,
    options?: RunOptions,
  ): Promise<void>;
}

export default Commonly;
