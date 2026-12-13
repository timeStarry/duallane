import type { V1Message } from "./store";

// Date.parse handles zone offsets but discards the last six RFC3339Nano
// digits. These distinguish multiple edits within the same millisecond.
function subMillisecond(value: string): number {
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(value)?.[1] ?? "";
  return Number(fraction.slice(3, 9).padEnd(6, "0"));
}

export function compareEditRevision(left?: string, right?: string): number {
  if (left === right) return 0;
  const a = Date.parse(left ?? "");
  const b = Date.parse(right ?? "");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(Number.isFinite(a)) - Number(Number.isFinite(b));
  return a - b || subMillisecond(left!) - subMillisecond(right!);
}

// History merges may prefer a row for its read status, reactions or local
// visibility. Carry the newest body independently without undoing a tombstone.
export function withNewerEdit(row: V1Message, other?: V1Message): V1Message {
  if (!other || other.id !== row.id || row.hiddenByCurrentUser || row.recalledAt ||
      other.hiddenByCurrentUser || other.recalledAt || (!other.editedAt && !other.editedLocally)) return row;
  const order = compareEditRevision(other.editedAt, row.editedAt);
  if (!order && other.editedAt && !row.blocks?.length && other.blocks?.length) return { ...row, blocks: other.blocks };
  if (order < 0 || (!order && (!other.editedLocally || row.editedLocally))) return row;
  return { ...row, plainText: other.plainText, blocks: other.blocks, editedAt: other.editedAt, editedLocally: other.editedLocally };
}
