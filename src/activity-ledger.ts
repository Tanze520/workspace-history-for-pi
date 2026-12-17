import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { optional, type StoreFiles } from "./store-fs.ts";
import { reserveSpace } from "./store-limits.ts";
import { SHA } from "./store-records.ts";
import { sha256 } from "./util.ts";

// All access is under metadata(). This is veto evidence, never proof of authorship.
export const MAX_ACTIVITY_PATHS = 4096;
const file = (files: StoreFiles) => path.join(files.root, "activity-ledger.bin");
interface Point { epoch: string; seq: number }
interface Stamp { writer: string; seq: number }
interface Row { latest: Stamp; other?: Stamp }
interface History { floor: number; rows: Map<string, Row> }
interface Ledger extends Point { attempts: History; committed: History; gap: number }

// Fixed-width slots let a completion replace an admitted stamp without growing the
// file, even at quota. Reserve the first two slots when creating the workspace.
// Header: magic/version, 16-byte epoch, high water mark, (floor, count) for
// each history and the last publication gap. Attempts cannot evict commits.
// Row: path SHA-256 and two (session SHA-256, uint64 sequence) pairs. Zero = absent.
const MAGIC = "WSFPACT1", HEADER = 64, ROW = 112, CHECKSUM = 32;
const ATTEMPTS = 32, COMMITTED = 44, GAP = 56;
const size = (count: number) => HEADER + Math.max(2, count) * ROW + CHECKSUM;
const checksum = (data: Buffer) => createHash("sha256").update(data.subarray(0, -CHECKSUM)).digest();

function encode(ledger: Ledger): Buffer {
  const data = Buffer.alloc(size(ledger.attempts.rows.size + ledger.committed.rows.size));
  data.write(MAGIC, 0, "ascii");
  data.write(ledger.epoch, 8, "hex");
  data.writeBigUInt64BE(BigInt(ledger.seq), 24);
  data.writeBigUInt64BE(BigInt(ledger.gap), GAP);
  let pos = HEADER;
  const stamp = (offset: number, value: Stamp) => {
    data.write(value.writer, offset, "hex");
    data.writeBigUInt64BE(BigInt(value.seq), offset + 32);
  };
  const write = (offset: number, history: History) => {
    data.writeBigUInt64BE(BigInt(history.floor), offset);
    data.writeUInt32BE(history.rows.size, offset + 8);
    for (const [hash, row] of history.rows) {
      data.write(hash, pos, "hex");
      stamp(pos + 32, row.latest);
      if (row.other) stamp(pos + 72, row.other);
      pos += ROW;
    }
  };
  write(ATTEMPTS, ledger.attempts);
  write(COMMITTED, ledger.committed);
  checksum(data).copy(data, data.length - CHECKSUM);
  return data;
}

class InvalidLedger extends Error {}
function check(ok: boolean): void {
  if (!ok) throw new InvalidLedger("Invalid activity ledger");
}

function parse(data: Buffer): Ledger {
  check(data.length >= size(0) && data.subarray(0, 8).equals(Buffer.from(MAGIC)) && checksum(data).equals(data.subarray(-CHECKSUM)));
  const epoch = data.toString("hex", 8, 24);
  const seq = Number(data.readBigUInt64BE(24)), gap = Number(data.readBigUInt64BE(GAP));
  check(Number.isSafeInteger(seq) && gap <= seq);
  const seen = new Set<number>([gap]);
  const stamp = (pos: number): Stamp => {
    const n = Number(data.readBigUInt64BE(pos + 32));
    check(n > 0 && n <= seq && !seen.has(n));
    seen.add(n);
    return { writer: data.toString("hex", pos, pos + 32), seq: n };
  };
  let pos = HEADER, high = gap;
  const history = (offset: number): History => {
    const floor = Number(data.readBigUInt64BE(offset)), count = data.readUInt32BE(offset + 8);
    check(count <= MAX_ACTIVITY_PATHS && pos + count * ROW <= data.length - CHECKSUM);
    if (floor) {
      check(count === MAX_ACTIVITY_PATHS && floor < seq && !seen.has(floor));
      seen.add(floor);
    }
    const rows = new Map<string, Row>();
    let last = floor;
    for (let i = 0; i < count; i++, pos += ROW) {
      const hash = data.toString("hex", pos, pos + 32);
      const latest = stamp(pos + 32);
      check(!rows.has(hash) && latest.seq > last);
      last = latest.seq;
      const other = data.subarray(pos + 72, pos + ROW).some(Boolean) ? stamp(pos + 72) : undefined;
      if (other) check(other.writer !== latest.writer && other.seq < latest.seq);
      rows.set(hash, { latest, other });
    }
    high = Math.max(high, last);
    return { floor, rows };
  };
  const attempts = history(ATTEMPTS), committed = history(COMMITTED);
  check(high === seq && data.length === size(attempts.rows.size + committed.rows.size) && !data.subarray(pos, -CHECKSUM).some(Boolean));
  return { epoch, seq, attempts, committed, gap };
}

async function read(files: StoreFiles): Promise<Ledger | null> {
  const name = file(files);
  const st = await optional(() => files.stat(name));
  if (!st) return null;
  const limit = size(2 * MAX_ACTIVITY_PATHS);
  check(st.size <= limit);
  return parse(await files.read(name, limit));
}

function fresh(): Ledger {
  const empty = (): History => ({ floor: 0, rows: new Map() });
  return { epoch: randomBytes(16).toString("hex"), seq: 0, attempts: empty(), committed: empty(), gap: 0 };
}

async function save(files: StoreFiles, ledger: Ledger, management = false): Promise<void> {
  const data = encode(ledger);
  if (management) return files.replaceManagement(file(files), data);
  await reserveSpace(files.root, data.length);
  await files.replace(file(files), data);
}

export async function ensureActivityLedger(files: StoreFiles): Promise<void> {
  if (!await optional(() => files.stat(file(files)))) await save(files, fresh());
}

export async function activityPoint(files: StoreFiles): Promise<Point> {
  let ledger = await read(files);
  if (!ledger) { ledger = fresh(); await save(files, ledger); }
  return { epoch: ledger.epoch, seq: ledger.seq };
}

export async function publishActivity(files: StoreFiles, session: string, hashes: readonly string[], kind: "track" | "finish" | "commit"): Promise<void> {
  if (!hashes.length) return;
  const ledger = await read(files) ?? fresh();
  const history = kind === "commit" ? ledger.committed : ledger.attempts;
  const { rows } = history;
  const before = rows.size;
  const writer = sha256(session);
  if (!Number.isSafeInteger(ledger.seq + hashes.length)) throw new Error("Activity sequence exhausted");
  for (const hash of hashes) {
    if (!SHA.test(hash)) throw new Error("Invalid activity digest");
    const old = rows.get(hash);
    // For any observer, one of the two most recent distinct writers is a peer.
    const other = old?.latest.writer === writer ? old.other : old?.latest;
    rows.delete(hash);
    rows.set(hash, { latest: { writer, seq: ++ledger.seq }, other });
    if (rows.size > MAX_ACTIVITY_PATHS) {
      const [key, row] = rows.entries().next().value!;
      history.floor = row.latest.seq;
      rows.delete(key);
    }
  }
  // Only already charged slots qualify for the bounded lease-management exception.
  try { await save(files, ledger, kind === "finish" && rows.size === before); }
  catch (error) {
    // A reported change may already be on disk. If publication failed before
    // rename (e.g. quota), mark the gap without growing or rolling back the file.
    if (kind === "commit") {
      const current = await read(files);
      if (current && current.epoch === ledger.epoch && current.seq < ledger.seq) {
        current.gap = ++current.seq;
        await save(files, current, true);
      }
    }
    throw error;
  }
}

export async function peerEvidence(files: StoreFiles, session: string, start: Point, committedOnly: boolean): Promise<{ hashes: Set<string>; incomplete: boolean }> {
  const hashes = new Set<string>();
  let ledger: Ledger | null;
  try { ledger = await read(files); }
  catch (error) { if (!(error instanceof InvalidLedger)) throw error; ledger = null; }
  if (!ledger || ledger.epoch !== start.epoch || !Number.isSafeInteger(start.seq) || start.seq < 0 || start.seq > ledger.seq) {
    return { hashes, incomplete: true };
  }
  const self = sha256(session);
  const histories = committedOnly ? [ledger.committed] : [ledger.attempts, ledger.committed];
  for (const { rows } of histories) {
    for (const [hash, { latest, other }] of rows) {
      const peer = latest.writer === self ? other : latest;
      if (peer && peer.seq > start.seq) hashes.add(hash);
    }
  }
  return { hashes, incomplete: start.seq < ledger.gap || histories.some(history => start.seq < history.floor) };
}
