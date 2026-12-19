/**
 * Keep a Rust board's Cargo.lock in step with what cargo resolved.
 *
 * When the user adds a crate, the Cargo.lock the editor sends is stale; the
 * backend then builds without --locked and returns the lock cargo wrote as
 * `cargo_lock` (docs/rust-compile-contract.md). Storing it means the next
 * build is --locked again (no index update, no re-resolve) and a downloaded
 * project builds the same versions on a real board.
 */
import { useEditorStore } from '../store/useEditorStore';

export const CARGO_LOCK = 'Cargo.lock';

/** Store `lock` as the group's Cargo.lock. Returns true when it changed. */
export function applyCargoLock(
  groupId: string | null | undefined,
  lock: string | null | undefined,
): boolean {
  if (!groupId || typeof lock !== 'string' || lock.length === 0) return false;
  const store = useEditorStore.getState();
  const files = store.getGroupFiles(groupId);
  if (!files.length) return false;
  const existing = files.find((f) => f.name === CARGO_LOCK);
  if (existing) {
    if (existing.content === lock) return false;
    store.setGroupFileContent(groupId, existing.id, lock);
  } else {
    store.addFileToGroup(groupId, { name: CARGO_LOCK, content: lock });
  }
  return true;
}
