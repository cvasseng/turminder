/**
 * What an address is (§38.4 "What counts as which address"), for every door
 * that lets the service reach out on someone else's say-so: the code
 * sandbox's egress proxy and the web tools (App. F.5 "Where a fetch may go").
 * Both import this; neither imports the other.
 *
 * It answers *what* an address is and never *whether it may pass*. The two
 * doors deliberately read the same class differently — the proxy refuses
 * loopback outright, the web tools gate it with private addresses behind
 * `web.fetch_allow_private_hosts` — so a verdict baked in here would be one
 * door's policy imposed on the other.
 */

export type AddressClass =
  | 'loopback'
  | 'metadata'
  | 'multicast'
  | 'broadcast'
  | 'nat64_local'
  | 'private'
  | 'public'
  | 'invalid';

const DOTTED_QUAD = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * An address in the one spelling the checks read: IPv4 dotted, IPv6 as the
 * URL standard serialises it (lower-case, compressed, no brackets), and an
 * IPv4-mapped IPv6 address as the IPv4 address it is — `::ffff:127.0.0.1`
 * reaches loopback, so it must be judged as loopback. Null when it is not an
 * address at all.
 */
export function canonicalAddress(raw: string): { v: 4 | 6; text: string } | null {
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (DOTTED_QUAD.test(bare)) {
    const parts = bare.split('.').map(Number);
    return parts.every((n) => n <= 255) ? { v: 4, text: parts.join('.') } : null;
  }
  if (!bare.includes(':')) return null;
  let host: string;
  try {
    host = new URL(`http://[${bare}]/`).hostname;
  } catch {
    return null;
  }
  const text = host.slice(1, -1);
  const mapped = text.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return { v: 4, text: [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.') };
  }
  return { v: 6, text };
}

/**
 * The stricter-wins order inside the classifier only: an address that is
 * neither private nor public is something no reading may soften. Not a door's
 * verdict — each door says what each class means to it.
 */
const special = (c: AddressClass): boolean => c !== 'private' && c !== 'public';

/** Whether an IPv4 address lies in `base/bits`. */
function inV4(text: string, base: string, bits: number): boolean {
  const n = (t: string) => t.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
  const size = 2 ** (32 - bits);
  return Math.floor(n(text) / size) === Math.floor(n(base) / size);
}

/** The first 16 bits of a canonical IPv6 address. */
function v6Head(text: string): number {
  const first = text.startsWith('::') ? '0' : (text.split(':')[0] ?? '0');
  return parseInt(first, 16);
}

/**
 * §38.4, exactly. Loopback: `127/8`, `0/8`, `::1`, `::`. Metadata: all of
 * `169.254/16`, `100.100.100.200`, `fd00:ec2::254`. Multicast (`224/4`,
 * `ff00::/8`) and broadcast. Private: `10/8`, `172.16/12`, `192.168/16`,
 * `fc00::/7`, `fe80::/10`, `fec0::/10`, `100.64/10` and `198.18/15`. The local
 * NAT64 block is its own class. The rest is public.
 */
export function classifyAddress(raw: string): AddressClass {
  const a = canonicalAddress(raw);
  if (!a) return 'invalid';
  if (a.v === 4) return classifyV4(a.text);
  // An IPv6 address that carries an IPv4 one is judged as both, and the
  // stricter answer wins: behind a NAT64 gateway `64:ff9b::10.0.0.5` is a
  // private host, whatever the IPv6 half looks like.
  const groups = expandV6(a.text);
  // Where the local-use NAT64 block carries its IPv4 depends on a prefix
  // length only the gateway's operator knows, so no reading can be trusted.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return 'nat64_local';
  const classes = [classifyV6(a.text), ...embeddedV4(groups).map(classifyV4)];
  return classes.find(special) ?? (classes.includes('private') ? 'private' : 'public');
}

function classifyV4(t: string): AddressClass {
  if (inV4(t, '127.0.0.0', 8) || inV4(t, '0.0.0.0', 8)) return 'loopback';
  if (inV4(t, '169.254.0.0', 16) || t === '100.100.100.200') return 'metadata';
  if (inV4(t, '224.0.0.0', 4)) return 'multicast';
  if (t === '255.255.255.255') return 'broadcast';
  if (inV4(t, '10.0.0.0', 8) || inV4(t, '172.16.0.0', 12) || inV4(t, '192.168.0.0', 16))
    return 'private';
  if (inV4(t, '100.64.0.0', 10) || inV4(t, '198.18.0.0', 15)) return 'private';
  return 'public';
}

function classifyV6(t: string): AddressClass {
  if (t === '::1' || t === '::') return 'loopback';
  if (t === 'fd00:ec2::254') return 'metadata';
  const head = v6Head(t);
  if (head >> 8 === 0xff) return 'multicast';
  // fe80::/10 (link-local) and fec0::/10 (site-local): the top ten bits.
  if (head >> 6 === 0x3fa || head >> 6 === 0x3fb) return 'private';
  // fc00::/7, unique local: the top seven bits.
  if (head >> 9 === 0x7e) return 'private';
  return 'public';
}

/** A canonical IPv6 address as its eight 16-bit groups. */
function expandV6(t: string): number[] {
  const [left, right] = t.includes('::') ? t.split('::') : [t, undefined];
  const parse = (part: string | undefined) =>
    part ? part.split(':').map((g) => parseInt(g, 16)) : [];
  const l = parse(left);
  const r = parse(right);
  return [...l, ...new Array<number>(8 - l.length - r.length).fill(0), ...r];
}

const v4Of = (a: number, b: number, c: number, d: number): string => [a, b, c, d].join('.');

/**
 * The IPv4 addresses an IPv6 address carries (§38.4): IPv4-mapped
 * `::ffff:0:0/96`, IPv4-translated `::ffff:0:0:0/96`, IPv4-compatible
 * `::/96`, NAT64 `64:ff9b::/96`, and 6to4 `2002::/16`. The local-use block
 * `64:ff9b:1::/48` is not read at all: it is its own class (`classifyAddress`).
 */
function embeddedV4(g: number[]): string[] {
  const last = v4Of(g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255);
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  const out: string[] = [];
  if (zero(0, 5) && g[5] === 0xffff) out.push(last);
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) out.push(last);
  if (zero(0, 6)) out.push(last);
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) out.push(last);
  if (g[0] === 0x2002) out.push(v4Of(g[1]! >> 8, g[1]! & 255, g[2]! >> 8, g[2]! & 255));
  return out;
}

/**
 * The names judged as names before anything resolves them (App. F.5 rule 1,
 * §38.4's field rejections): the cloud metadata names, `localhost`, and the
 * suffixes that only ever mean the local network. Null for any other name —
 * only resolving it can tell. `host` is lower-case, as `URL` gives it.
 */
export function classifyName(host: string): AddressClass | null {
  if (host === 'metadata' || host === 'metadata.google.internal') return 'metadata';
  if (host === 'localhost') return 'loopback';
  if (host.endsWith('.local') || host.endsWith('.internal')) return 'private';
  return null;
}
