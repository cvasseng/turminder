import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeGoogleEvent {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  status?: string;
  updated?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email?: string; responseStatus?: string; self?: boolean }[];
  recurringEventId?: string;
  htmlLink?: string;
}

/** Google's calendar API and token endpoint, enough of them to test against. */
export class FakeGoogle {
  private server: http.Server | null = null;
  readonly requests: {
    method: string;
    path: string;
    query: Record<string, string>;
    body: any;
  }[] = [];
  events: FakeGoogleEvent[] = [];
  calendars = [{ id: 'primary', summary: 'Alex', primary: true }];
  /** Scope string returned by the token endpoint. */
  tokenScope =
    'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events';
  nextId = 1;
  /** The access token the token endpoint hands out — how a test tells accounts apart. */
  accessToken = 'fake-access-token';
  /** The refresh token a code exchange hands out — a sentinel, in a leak test. */
  refreshToken = 'fake-refresh-token';
  /** Answer a refresh the way Google does for a revoked grant. */
  refuseRefresh = false;

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: any = raw;
        try {
          body = raw.startsWith('{')
            ? JSON.parse(raw)
            : Object.fromEntries(new URLSearchParams(raw));
        } catch {
          /* leave raw */
        }
        this.requests.push({
          method: req.method ?? 'GET',
          path: url.pathname,
          query: Object.fromEntries(url.searchParams.entries()),
          body,
        });
        const json = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };

        if (url.pathname === '/token') {
          if (this.refuseRefresh && body?.grant_type === 'refresh_token') {
            return json(400, { error: 'invalid_grant' });
          }
          return json(200, {
            access_token: this.accessToken,
            refresh_token: this.refreshToken,
            expires_in: 3600,
            scope: this.tokenScope,
          });
        }
        if (url.pathname === '/calendar/v3/users/me/calendarList') {
          return json(200, { items: this.calendars });
        }
        const eventsPath = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname);
        if (eventsPath && req.method === 'GET') {
          return json(200, { items: this.events });
        }
        if (eventsPath && req.method === 'POST') {
          const created: FakeGoogleEvent = {
            id: `created-${this.nextId++}`,
            updated: new Date().toISOString(),
            ...body,
          };
          this.events.push(created);
          return json(200, created);
        }
        const oneEvent = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(
          url.pathname,
        );
        if (oneEvent && req.method === 'GET') {
          const existing = this.events.find((e) => e.id === oneEvent[2]);
          if (!existing) return json(404, { error: 'not found' });
          return json(200, existing);
        }
        if (oneEvent && req.method === 'PATCH') {
          const existing = this.events.find((e) => e.id === oneEvent[2]);
          if (!existing) return json(404, { error: 'not found' });
          Object.assign(existing, body, { updated: new Date().toISOString() });
          return json(200, existing);
        }
        if (oneEvent && req.method === 'DELETE') {
          this.events = this.events.filter((e) => e.id !== oneEvent[2]);
          res.writeHead(204).end();
          return;
        }
        return json(404, { error: 'no route' });
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }
}

/** Rewrites googleapis.com and oauth2.googleapis.com to the fake server. */
export function googleFetch(base: string): typeof globalThis.fetch {
  return (async (input: any, init?: any) => {
    const url = new URL(String(input instanceof URL ? input : (input.url ?? input)));
    const path = url.hostname.startsWith('oauth2') ? '/token' : url.pathname;
    return globalThis.fetch(new URL(path + url.search, base), init);
  }) as unknown as typeof globalThis.fetch;
}

/**
 * Several fake Google accounts behind one fetch, the way one Google answers
 * every account: a token refresh goes to the fake whose refresh token it
 * carries, and an API call to the fake whose access token it carries.
 */
export function googleFetchAccounts(
  accounts: { base: string; refreshToken: string; accessToken: string }[],
): typeof globalThis.fetch {
  return (async (input: any, init?: any) => {
    const url = new URL(String(input instanceof URL ? input : (input.url ?? input)));
    let target: string | undefined;
    if (url.hostname.startsWith('oauth2')) {
      const refresh = new URLSearchParams(String(init?.body ?? '')).get('refresh_token');
      target = accounts.find((a) => a.refreshToken === refresh)?.base;
    } else {
      const bearer = String(init?.headers?.authorization ?? '').replace(/^Bearer /, '');
      target = accounts.find((a) => a.accessToken === bearer)?.base;
    }
    if (!target) return new Response('{"error":"unknown account"}', { status: 401 });
    const path = url.hostname.startsWith('oauth2') ? '/token' : url.pathname;
    return globalThis.fetch(new URL(path + url.search, target), init);
  }) as unknown as typeof globalThis.fetch;
}
