import { log } from '../../../core/logger.js';
import { errMessage } from '../../../core/errors.js';
import { isoPlusSeconds, nowIso } from '../../../core/time.js';
import type { SubmitInput } from '../../../ingress/intake.js';
import { PollingSource, type PollResult, type SourceDeps } from '../../../ingress/source.js';
import { DEFAULT_GOOGLE_ACCOUNT, googleAuthCommand } from './auth.js';
import type { CalendarClient, CalendarEvent } from './calendar.js';

const l = log('gcal');

export interface CalendarSourceConfig {
  pollSeconds: number;
  /** How far ahead a meeting is announced. */
  leadMinutes: number;
  /** Also emit when an already-announced event changes (time, place, cancel). */
  watchChanges: boolean;
}

interface SeenEntry {
  /** Google's `updated` stamp when we last announced this occurrence. */
  updated: string;
  start: string;
}

/**
 * Turns the calendar into events (§4.3). Two things are worth an event: a
 * meeting about to start, and a change to one we already announced. Everything
 * else is just the calendar being the calendar.
 *
 * One poller over every Google account (§19.6), each over its own calendars in
 * list order. An account whose token is missing or refused is skipped with a
 * warning; the others keep polling.
 */
export class CalendarSource extends PollingSource {
  constructor(
    deps: SourceDeps,
    private readonly clients: CalendarClient[],
    private readonly config: CalendarSourceConfig,
  ) {
    super('google.calendar', deps, config.pollSeconds * 1000);
  }

  protected override async ready(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.clients.some((c) => c.authorised)) {
      const first = this.clients[0]?.account ?? DEFAULT_GOOGLE_ACCOUNT;
      return { ok: false, reason: `not authorised — run \`${googleAuthCommand(first)}\`` };
    }
    return { ok: true };
  }

  protected async poll(): Promise<PollResult> {
    const seenKey = 'source:google.calendar:seen';
    const seen = this.deps.meta.json<Record<string, SeenEntry>>(seenKey, {});
    const events: SubmitInput[] = [];
    const horizonS = Math.max(this.config.leadMinutes * 60, 900);

    const failures: unknown[] = [];
    let attempted = 0;
    for (const client of this.clients) {
      if (!client.authorised) {
        l.warn({ account: client.account }, 'calendar account has no token; skipping it');
        continue;
      }
      attempted += 1;
      let upcoming: CalendarEvent[];
      try {
        upcoming = await this.listAccount(client, horizonS);
      } catch (e) {
        l.warn(
          { account: client.account, err: errMessage(e) },
          'calendar account failed; skipping it',
        );
        failures.push(e);
        continue;
      }
      for (const event of upcoming) {
        if (event.status === 'cancelled') continue;
        if (event.all_day) continue;
        // The `default` account keeps the key it always had, so an upgraded
        // install does not announce again what it already announced (App. B).
        const occurrence = `${event.calendar_id}:${event.id}:${event.start}`;
        const key =
          client.account === DEFAULT_GOOGLE_ACCOUNT
            ? occurrence
            : `${client.account}:${occurrence}`;
        const previous = seen[key];
        if (!previous) {
          events.push(this.upcomingEvent(event, key));
          seen[key] = { updated: event.updated ?? '', start: event.start };
        } else if (
          this.config.watchChanges &&
          event.updated &&
          event.updated !== previous.updated
        ) {
          events.push(this.changedEvent(event, key, previous));
          seen[key] = { updated: event.updated, start: event.start };
        }
      }
    }
    // Every account that was tried failed: that is the poller failing, and
    // the base class's backoff is the right answer to it.
    if (attempted && failures.length === attempted) throw failures[0];

    // Forget occurrences that are well past: the map is a dedupe set, not history.
    const cutoff = Date.now() - 24 * 3600_000;
    for (const [key, entry] of Object.entries(seen)) {
      if (Date.parse(entry.start) < cutoff) delete seen[key];
    }
    this.deps.meta.setJson(seenKey, seen);
    if (events.length) l.debug({ count: events.length }, 'calendar produced events');
    return { events };
  }

  private async listAccount(
    client: CalendarClient,
    horizonS: number,
  ): Promise<CalendarEvent[]> {
    const events: CalendarEvent[] = [];
    for (const calendarId of client.calendars) {
      events.push(
        ...(await client.listEvents({
          calendarId,
          timeMin: nowIso(),
          timeMax: isoPlusSeconds(horizonS),
        })),
      );
    }
    return events;
  }

  private upcomingEvent(event: CalendarEvent, key: string): SubmitInput {
    return {
      type: 'calendar.event_upcoming',
      source: `gcal.${event.calendar_id}`,
      payload: {
        event: event,
        minutes_until: Math.round((Date.parse(event.start) - Date.now()) / 60_000),
      },
      occurred_at: nowIso(),
      idempotency_key: `upcoming:${key}`,
      // One meeting at a time, in order.
      serialization_key: `calendar:${event.calendar_id}:${event.id}`,
    };
  }

  private changedEvent(event: CalendarEvent, key: string, previous: SeenEntry): SubmitInput {
    return {
      type: 'calendar.event_changed',
      source: `gcal.${event.calendar_id}`,
      payload: { event, previous_start: previous.start },
      occurred_at: event.updated ?? nowIso(),
      idempotency_key: `changed:${key}:${event.updated ?? ''}`,
      serialization_key: `calendar:${event.calendar_id}:${event.id}`,
    };
  }
}
