import { promises as fs } from "node:fs";

const MiB = 2 ** 20;
/** Logical payload limits, not a claim about filesystem blocks, inodes, external rescue copies or disk quotas. */
export const STORE_LIMITS = Object.freeze({
  objectFile: 128 * MiB, logPool: 128 * MiB, turnsFile: 16 * MiB, actionsFile: 4 * MiB,
  turnRecord: 8 * MiB, actionRecord: 256 * 1024, journalFile: 16 * MiB,
  journalHeadroom: 40 * MiB, journalProgressIO: 256 * MiB, smallMetadata: MiB,
});

export function within(bytes: number, max: number, label: string): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > max) throw new Error(`Store size limit exceeded for ${label}: ${bytes} (limit ${max} bytes)`);
}

/** Best-effort physical free-space floor as well as the logical budgets. External writers can still exhaust the disk. */
export async function reserveSpace(root: string, bytes: number, headroom = STORE_LIMITS.journalHeadroom): Promise<void> {
  const st = await fs.statfs(root, { bigint: true });
  if (st.bavail * st.bsize < BigInt(bytes) + BigInt(headroom)) throw new Error(`Insufficient free space for store write; preserving ${headroom} bytes of restore journal headroom`);
}
