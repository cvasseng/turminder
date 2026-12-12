import fs from 'node:fs';
import { z } from 'zod';
import { pngSize } from '../../docs/screenshot.js';
import { FileStoreError, type FileStore } from '../../files/store.js';
import { ACCEPTED_MIME } from '../../uploads/store.js';
import type { FilesIndex } from '../../rag/files-index.js';
import type { ProjectScope } from '../../projects/scope.js';
import { didYouMean, PathRejected } from '../paths.js';
import {
  toolError,
  type ImageOutcome,
  type ToolContext,
  type ToolDefinition,
} from '../types.js';

export interface FilesDeps {
  store: FileStore;
  index: FilesIndex;
  /** Which project islands this conversation may search (§31.3). */
  scope: ProjectScope;
}

/**
 * Store errors are outcomes the model should reason about, not exceptions.
 * `suggest` names the path that was actually asked for, so a `not_found`
 * carries up to 3 guesses at what was meant (App. F.8, X3) — computed from
 * the store's own listing, never a model call.
 */
function asError(
  e: unknown,
  suggest?: { store: FileStore; attempted: string },
): { error: string; message: string; did_you_mean?: string[] } {
  if (e instanceof FileStoreError) {
    if (e.code === 'not_found' && suggest) {
      const guesses = didYouMean(
        suggest.store.list().map((f) => f.path),
        suggest.attempted,
      );
      return toolError(e.code, e.message, guesses.length ? { did_you_mean: guesses } : {});
    }
    return toolError(e.code, e.message);
  }
  if (e instanceof PathRejected) return toolError('path_rejected', e.reason);
  throw e;
}

const pathArg = z.string().min(1).describe('store-relative path, e.g. notes/todo.md');
const messageArg = z.string().min(1).describe('git commit message, one line');

/** App. A `view_image_max_mb`: the largest picture `files.view_image` will show (§26.4). */
export const VIEW_IMAGE_MAX_MB = 8;
/**
 * App. A `view_image_max_megapixels`: the most pixels a picture's own header
 * may claim (§26.4). A few bytes can claim a billion pixels a side, and that
 * claim is not something to hand a model server.
 */
export const VIEW_IMAGE_MAX_MEGAPIXELS = 40;
/** App. A `view_image_max_per_run`: pictures shown in one run (§26.4). */
export const VIEW_IMAGE_MAX_PER_RUN = 4;

/**
 * What a picture is, from its first bytes (§26.4) — never from its name, which
 * is whatever somebody typed. The four types an upload may be (§26.1), with
 * the width and height its header states. A file that starts like one of them
 * but whose header cannot be read is not shown: an endpoint handed a broken
 * picture refuses the whole call, and that would end the run.
 */
export function sniffImage(
  buf: Buffer,
): { mime: string; width: number; height: number } | null {
  const at = (s: string, offset: number) =>
    buf.toString('latin1', offset, offset + s.length) === s;
  let found: { mime: string; width: number; height: number } | null = null;
  if (
    buf.length >= 8 &&
    buf.readUInt32BE(0) === 0x89504e47 &&
    buf.readUInt32BE(4) === 0x0d0a1a0a
  ) {
    const size = pngSize(buf);
    found = size && { mime: 'image/png', ...size };
  } else if (buf.length >= 10 && (at('GIF87a', 0) || at('GIF89a', 0))) {
    found = { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  } else if (buf.length >= 16 && at('RIFF', 0) && at('WEBP', 8)) {
    found = webpSize(buf);
  } else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    found = jpegSize(buf);
  }
  if (!found || !(found.width > 0) || !(found.height > 0)) return null;
  return found.mime in ACCEPTED_MIME ? found : null;
}

/** The three WebP flavours each state their size differently (RFC 9649). */
function webpSize(buf: Buffer): { mime: string; width: number; height: number } | null {
  const chunk = buf.toString('latin1', 12, 16);
  if (chunk === 'VP8 ' && buf.length >= 30 && buf.readUIntBE(23, 3) === 0x9d012a) {
    return {
      mime: 'image/webp',
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return {
      mime: 'image/webp',
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (chunk === 'VP8X' && buf.length >= 30) {
    return {
      mime: 'image/webp',
      width: buf.readUIntLE(24, 3) + 1,
      height: buf.readUIntLE(27, 3) + 1,
    };
  }
  return null;
}

/** Walk the JPEG segments to the first frame header (SOF), which holds the size. */
function jpegSize(buf: Buffer): { mime: string; width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1]!;
    // Fill bytes before a marker.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Markers that stand alone, with no length after them.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      if (offset + 9 > buf.length) return null;
      return {
        mime: 'image/jpeg',
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    // The image data begins, or the file ends, before any frame header.
    if (marker === 0xda || marker === 0xd9) return null;
    offset += 2 + buf.readUInt16BE(offset + 2);
  }
  return null;
}

/**
 * One picture from the store, checked (§26.4, F.8): the path by the store's
 * own resolver (traversal, symlinks), then existence, then that it is a
 * regular file, then the size, then the type from the bytes, then the pixels
 * its header claims. Store errors are thrown for the caller's `asError`, like
 * every other `files.*` tool.
 *
 * Opened without blocking and checked again on the descriptor, then read
 * through it for at most one byte past the cap: a FIFO named `pipe.png` must
 * never stall the event loop, and a file that grows after the check must
 * never be read whole.
 */
function readImage(
  store: FileStore,
  rel: string,
):
  | { path: string; data: Buffer; mime: string; width: number; height: number }
  | { error: string; message: string } {
  const { abs, rel: clean } = store.locate(rel);
  if (!fs.existsSync(abs)) throw new FileStoreError('not_found', `no such file: ${clean}`);
  const notAFile = () =>
    toolError(
      'not_an_image',
      `${clean} is not a regular file, so it is not a picture and nothing was shown`,
    );
  const before = fs.statSync(abs);
  if (before.isDirectory()) throw new FileStoreError('is_directory', `${clean} is a directory`);
  if (!before.isFile()) return notAFile();
  const max = VIEW_IMAGE_MAX_MB * 1024 * 1024;
  const tooLarge = (bytes: string) =>
    toolError(
      'too_large',
      `${clean} is ${bytes}, over the ${VIEW_IMAGE_MAX_MB} MB files.view_image will show, so nothing was shown`,
    );
  if (before.size > max) return tooLarge(`${before.size} bytes`);
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let data: Buffer;
  try {
    // The path may have changed between the stat and the open.
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) throw new FileStoreError('is_directory', `${clean} is a directory`);
    if (!stat.isFile()) return notAFile();
    // One byte past the cap is enough to know a file grew over it.
    const buf = Buffer.allocUnsafe(max + 1);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, read);
      if (n === 0) break;
      read += n;
    }
    if (read > max) return tooLarge(`more than ${max} bytes`);
    // A copy of what was read, so the cap-sized buffer is not held on to.
    data = Buffer.from(buf.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  const kind = sniffImage(data);
  if (!kind) {
    return toolError(
      'not_an_image',
      `${clean} is not a PNG, JPEG, WebP or GIF picture (judged by its contents, not its name), so nothing was shown`,
    );
  }
  const pixels = kind.width * kind.height;
  if (pixels > VIEW_IMAGE_MAX_MEGAPIXELS * 1_000_000) {
    return toolError(
      'too_large',
      `${clean} claims ${kind.width}×${kind.height} = ${pixels} pixels, over the ${VIEW_IMAGE_MAX_MEGAPIXELS} megapixels files.view_image will show, so nothing was shown`,
    );
  }
  return { path: clean, data, ...kind };
}

/**
 * The `files` integration (App. F.8, §18). Two constraints are deliberate and
 * load-bearing: `files.edit` matches exactly once, and every write takes a
 * commit message. The first keeps a small model from silently losing half a
 * file; the second is what makes the git history readable afterwards.
 */
export function filesTools(deps: FilesDeps): ToolDefinition[] {
  const { store, index } = deps;
  return [
    {
      name: 'files.list',
      /** An empty directory listing (§20.9). */
      isEmpty: (result) => ((result as { entries?: unknown[] }).entries ?? []).length === 0,
      description:
        "List files in the shared workspace — the user's notes, todo lists, drafts and plans. Use it to find out what exists before reading or searching. Your own skills and handlers are not here; config.read reaches those.",
      tier: 'ro',
      args: z.object({
        dir: z.string().optional().describe('subdirectory to list; omit for the whole store'),
        glob: z.string().optional().describe('filter, e.g. *.md or meeting-notes/**'),
      }),
      async execute(args: { dir?: string; glob?: string }) {
        try {
          return { entries: store.list({ ...args }) };
        } catch (e) {
          return asError(e);
        }
      },
    },
    {
      name: 'files.read',
      description:
        'Read one file from the shared workspace. Binary files (images, PDFs) return metadata only — their contents cannot be read yet.',
      tier: 'ro',
      /**
       * Returning a document *is* this tool's job, and it takes offset/limit
       * for when a caller wants less (§20.3). Capping a normal-sized note at
       * the default 4000 would make "read me that note" fail by design; the
       * elision pass (§20.4) reclaims the space once the note is stale.
       */
      maxResultChars: 20_000,
      args: z.object({
        path: pathArg,
        offset_lines: z.number().int().nonnegative().optional(),
        limit_lines: z.number().int().positive().optional(),
      }),
      async execute(args: { path: string; offset_lines?: number; limit_lines?: number }) {
        try {
          return store.read(args.path, {
            ...(args.offset_lines !== undefined ? { offsetLines: args.offset_lines } : {}),
            ...(args.limit_lines !== undefined ? { limitLines: args.limit_lines } : {}),
          });
        } catch (e) {
          return asError(e, { store, attempted: args.path });
        }
      },
    },
    {
      name: 'files.write',
      description:
        'Create a file, or replace one completely. Prefer files.edit for changing part of an existing file — this overwrites everything. Commits to git.',
      tier: 'se',
      // §20.6: the file is the store, so the arg need not be the store too.
      bulkArgs: ['content'],
      args: z.object({ path: pathArg, content: z.string(), message: messageArg }),
      effect: (args: { path: string }, result: { path?: string; action?: string }) =>
        `${result.action === 'created' ? 'created' : 'wrote'} ${result.path ?? args.path}`,
      async execute(args: { path: string; content: string; message: string }) {
        try {
          return store.write(args.path, args.content, args.message);
        } catch (e) {
          return asError(e);
        }
      },
    },
    {
      name: 'files.append',
      description:
        'Add to the end of a file, creating it if it does not exist. The safe way to add a line to a list. Commits to git.',
      tier: 'se',
      bulkArgs: ['content'],
      args: z.object({ path: pathArg, content: z.string(), message: messageArg }),
      effect: (args: { path: string }, result: { path?: string }) =>
        `appended to ${result.path ?? args.path}`,
      async execute(args: { path: string; content: string; message: string }) {
        try {
          return store.append(args.path, args.content, args.message);
        } catch (e) {
          return asError(e, { store, attempted: args.path });
        }
      },
    },
    {
      name: 'files.edit',
      description:
        'Replace one exact piece of text in a file. `find` must appear exactly once — include enough surrounding text to make it unique. This is how you tick a checkbox or change a line without touching the rest. Commits to git.',
      tier: 'se',
      args: z.object({
        path: pathArg,
        find: z.string().min(1).describe('the exact text to replace, appearing exactly once'),
        replace: z.string().describe('what to put there instead'),
        message: messageArg,
      }),
      effect: (args: { path: string }, result: { path?: string }) =>
        `edited ${result.path ?? args.path}`,
      async execute(args: { path: string; find: string; replace: string; message: string }) {
        try {
          return store.edit(args.path, args.find, args.replace, args.message);
        } catch (e) {
          return asError(e, { store, attempted: args.path });
        }
      },
    },
    {
      name: 'files.search',
      /** No hits (§20.9). */
      isEmpty: (result) => ((result as { results?: unknown[] }).results ?? []).length === 0,
      description:
        'Search the shared workspace by meaning. This searches files only — your own memory is a separate store, reached with memory.query.',
      tier: 'ro',
      args: z.object({
        query: z.string().min(1),
        k: z.number().int().min(1).max(20).optional(),
      }),
      async execute(args: { query: string; k?: number }, ctx: ToolContext) {
        // Scope lives in retrieval, never in the model's discipline (§31.3):
        // a file under an unloaded project is not filtered out of the answer,
        // it never reaches it.
        const { results, mode } = await index.search(
          args.query,
          args.k ?? 5,
          deps.scope.loaded(ctx.conversationId),
        );
        return {
          results: results.map((r) => ({
            path: r.path,
            excerpt: r.excerpt,
            score: Number(r.score.toFixed(4)),
          })),
          retrieval: mode,
        };
      },
    },
    {
      name: 'files.view_image',
      description:
        'Look at a picture in the shared workspace — a screenshot, a scan, a chart (PNG, JPEG, WebP or GIF). The picture is shown to you right after the call.',
      tier: 'ro',
      args: z.object({ path: pathArg }),
      async execute(args: { path: string }, ctx: ToolContext) {
        try {
          // Where the file is comes first: "the file is still there" must
          // never be said about a file that is not (§26.4).
          const { abs, rel } = store.locate(args.path);
          if (!fs.existsSync(abs))
            throw new FileStoreError('not_found', `no such file: ${rel}`);
          if (!ctx.runImages?.vision) {
            return toolError(
              'no_vision',
              `You cannot see pictures with this model — its endpoint has no vision capability — so nothing was shown. The file is still at ${rel}.`,
            );
          }
          if (ctx.runImages.shown >= VIEW_IMAGE_MAX_PER_RUN) {
            return toolError(
              'too_many_images',
              `This run has already been shown ${VIEW_IMAGE_MAX_PER_RUN} pictures, the most one run may see, so nothing more was shown. Work with what you have seen; a later message can look again.`,
              { max: VIEW_IMAGE_MAX_PER_RUN },
            );
          }
          const image = readImage(store, args.path);
          if ('error' in image) return image;
          // Small text only: the bytes follow as an image part, never here.
          return {
            path: image.path,
            mime: image.mime,
            bytes: image.data.length,
            width: image.width,
            height: image.height,
            shown: true,
          };
        } catch (e) {
          return asError(e);
        }
      },
      /**
       * The bytes, for the dispatcher to hand to the loop beside the result
       * (§26.4). Read again rather than carried out of `execute`, because the
       * result crosses the MCP transport as text and nothing may smuggle a
       * picture through it. Checked again too, strictly: the bytes must be
       * the ones the result described — length, type and size — or the call
       * becomes an error, because `shown: true` means it was shown.
       */
      async image(
        args: { path: string },
        result: {
          shown?: unknown;
          mime?: unknown;
          bytes?: unknown;
          width?: unknown;
          height?: unknown;
        },
      ): Promise<ImageOutcome> {
        if (result?.shown !== true) return null;
        const changed = (code: 'not_found' | 'not_an_image') =>
          toolError(
            code,
            `${args.path} changed before it could be shown, so nothing was shown; look at it again if you still need it`,
          );
        let image: ReturnType<typeof readImage>;
        try {
          image = readImage(store, args.path);
        } catch (e) {
          return changed(
            e instanceof FileStoreError && e.code === 'not_found'
              ? 'not_found'
              : 'not_an_image',
          );
        }
        if (
          'error' in image ||
          image.data.length !== result.bytes ||
          image.mime !== result.mime ||
          image.width !== result.width ||
          image.height !== result.height
        ) {
          return changed('not_an_image');
        }
        return { path: image.path, data: image.data, mediaType: image.mime };
      },
    },
    {
      name: 'files.delete',
      description:
        "Delete a file from the shared workspace. Git makes it recoverable, but it is still the user's file — say what you are deleting and why in the message.",
      tier: 'se',
      args: z.object({ path: pathArg, message: messageArg }),
      /**
       * The one tool gated by default whose generic rendering reads wrong
       * (§7.3): `message` is the commit message, and a dialog that labels it
       * "Message" invites the reader to think somebody is writing to *them*.
       * Naming it what it is — the reason, which git keeps — is the difference
       * between a line that explains the deletion and a line that confuses it.
       */
      confirmSummary(args: { path: string; message: string }) {
        return {
          action: 'delete a file',
          lines: [
            { label: 'File', value: args.path },
            { label: 'Reason (kept in the file history)', value: args.message },
          ],
        };
      },
      async execute(args: { path: string; message: string }) {
        try {
          return store.delete(args.path, args.message);
        } catch (e) {
          return asError(e);
        }
      },
    },
  ];
}
