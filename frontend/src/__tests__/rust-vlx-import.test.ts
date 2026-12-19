// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { importVlxFile } from '../utils/vlxFile';

it('restores the Rust board’s saved file group when importing a project', async () => {
  const boardId = 'xiao-esp32c6';
  const groupId = 'rust-workspace';
  const files = [{ name: 'Cargo.toml', content: '[package]\nname = "example"\n' }];
  const data = {
    format: 'velxio-project',
    version: 1,
    boards: [{
      id: boardId,
      boardKind: boardId,
      x: 0,
      y: 0,
      activeFileGroupId: groupId,
      languageMode: 'rust',
    }],
    fileGroups: { [groupId]: files },
    components: [],
    wires: [],
    activeBoardId: boardId,
  };

  await importVlxFile({ text: async () => JSON.stringify(data) } as File);

  const board = useSimulatorStore.getState().boards.find((candidate) => candidate.id === boardId);
  expect(board).toMatchObject({ activeFileGroupId: groupId, languageMode: 'rust' });
  expect(useEditorStore.getState().getGroupFiles(groupId)).toMatchObject(files);
  expect(useEditorStore.getState().activeGroupId).toBe(groupId);
});
