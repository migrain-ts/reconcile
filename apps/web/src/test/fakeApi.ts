/**
 * Test double of the Reconcile API: a route table answered by an injected `fetch`, and a fake
 * EventSource whose instances the tests drive. Each page test mocks `@/api/client` so the shared
 * `api` instance is the real client built on these two.
 */
import { act } from '@testing-library/react';

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

export const json = (status: number, body?: unknown) =>
  new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const routes = new Map<string, Handler>();
/** Every request received, as "METHOD /path". */
export const calls: string[] = [];

/** Answers `METHOD /path` with a JSON body (or a custom handler). */
export function on(method: string, path: string, body: unknown, status = 200): void {
  routes.set(`${method} ${path}`, typeof body === 'function' ? (body as Handler) : () => json(status, body));
}

export async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const key = `${init.method ?? 'GET'} ${url.pathname}`;
  calls.push(key);
  const h = routes.get(key);
  return h ? h(url, init) : json(404, { error: 'not_found', message: `no fake route ${key}` });
}

export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onerror: ((e: Event) => void) | null = null;
  private listeners = new Map<string, Set<(e: MessageEvent) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: MessageEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  close(): void {
    this.closed = true;
  }
  /** Delivers one SSE event (inside act, so React flushes the update). */
  emit(type: string, data: unknown): void {
    act(() => {
      for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) }));
    });
  }
}

export function resetFakeApi(): void {
  routes.clear();
  calls.length = 0;
  FakeEventSource.instances = [];
}
