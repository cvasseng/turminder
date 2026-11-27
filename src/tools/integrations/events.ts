import { z } from 'zod';
import { log } from '../../core/logger.js';
import type { EventIntake } from '../../ingress/intake.js';
import { toolError, type ToolContext, type ToolDefinition } from '../types.js';

const l = log('tool:events');

/**
 * Namespaces the system itself emits (App. B), refused to both `events.emit`
 * and a `schedule.create` `event_type` (§6.2, §35.3.2). The trust class,
 * payload and keys of those belong to the sources that emit them, and nothing
 * a model names can earn a `user_fields` entry. `notification.` is here
 * because a forged `notification.action` is a forged click.
 */
export const RESERVED_EVENT_PREFIXES = [
  'system.',
  'chat.',
  'watch.',
  'file.',
  'email.',
  'embed.',
  'page.',
  'integration.',
  'notification.',
] as const;

/**
 * `events.emit` (App. F.4). Provenance — `caused_by`, depth, and the emitting
 * run — is stamped here from the run context, never from the model's arguments.
 */
export function eventsTools(intake: EventIntake): ToolDefinition[] {
  return [
    {
      name: 'events.emit',
      description:
        "Emit a new internal event onto the assistant's own event loop. Use this to hand work to another behaviour, not to talk to the user.",
      tier: 'se',
      args: z.object({
        type: z.string().describe('dot-namespaced event type, e.g. reminder.due'),
        payload: z.record(z.string(), z.unknown()).default({}),
        serialization_key: z
          .string()
          .optional()
          .describe('events sharing this key are processed strictly in order'),
      }),
      async execute(
        args: { type: string; payload: Record<string, unknown>; serialization_key?: string },
        ctx: ToolContext,
      ) {
        const reserved = RESERVED_EVENT_PREFIXES.find((p) => args.type.startsWith(p));
        if (reserved) {
          return toolError(
            'reserved_event_type',
            `"${reserved}" is reserved for events the system itself emits (App. B) — pick your own namespace, like "digest.due".`,
            { prefix: reserved },
          );
        }
        const result = intake.submit({
          type: args.type,
          source: ctx.handlerName ? `handler.${ctx.handlerName}` : 'agent',
          payload: args.payload ?? {},
          serialization_key: args.serialization_key ?? null,
          caused_by: ctx.eventId,
          emitted_by_run: ctx.runId,
        });
        if (result.status === 'rejected') {
          l.warn({ type: args.type, reason: result.reason }, 'emit rejected');
          return toolError(
            'loop_rejected',
            `the event was not emitted: ${result.reason}. Do not emit it again; change what you emit or stop.`,
            { reason: result.reason },
          );
        }
        return { event_id: result.event.id, status: result.status };
      },
    },
  ];
}
