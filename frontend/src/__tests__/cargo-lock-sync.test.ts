import { beforeEach, describe, expect, it } from 'vitest';
import { applyCargoLock } from '../lib/cargoLock';
import { useEditorStore } from '../store/useEditorStore';

const GID = 'group-rust-test';

function lockFile(gid: string) {
  return useEditorStore.getState().getGroupFiles(gid).find((f) => f.name === 'Cargo.lock');
}

describe('applyCargoLock', () => {
  beforeEach(() => {
    useEditorStore.getState().deleteFileGroup(GID);
  });

  it('replaces a stale lock without marking it modified', () => {
    useEditorStore.getState().createFileGroup(GID, [
      { name: 'Cargo.toml', content: '[package]\nname = "x"\n' },
      { name: 'Cargo.lock', content: '# old\n' },
    ]);
    expect(applyCargoLock(GID, '# new\n')).toBe(true);
    expect(lockFile(GID)?.content).toBe('# new\n');
    expect(lockFile(GID)?.modified).toBe(false);
  });

  it('adds the lock when the project had none', () => {
    useEditorStore.getState().createFileGroup(GID, [{ name: 'Cargo.toml', content: 'x' }]);
    expect(applyCargoLock(GID, '# generated\n')).toBe(true);
    expect(lockFile(GID)?.content).toBe('# generated\n');
  });

  it('does nothing without a lock, a group, or a change', () => {
    useEditorStore.getState().createFileGroup(GID, [
      { name: 'Cargo.toml', content: 'x' },
      { name: 'Cargo.lock', content: '# same\n' },
    ]);
    expect(applyCargoLock(GID, null)).toBe(false);
    expect(applyCargoLock(GID, undefined)).toBe(false);
    expect(applyCargoLock(GID, '# same\n')).toBe(false);
    expect(applyCargoLock(undefined, '# x\n')).toBe(false);
    expect(applyCargoLock('no-such-group', '# x\n')).toBe(false);
  });
});
