import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Scene } from '../types';
import { countScenesByStatus, toggleExclusiveFilter } from './sceneFilters';

function scene(id: string, status: Scene['status']): Scene {
  return {
    id,
    playId: 'play',
    number: 1,
    title: id,
    status,
  };
}

describe('countScenesByStatus', () => {
  it('counts each stored status separately', () => {
    const counts = countScenesByStatus([
      scene('a', 'not_started'),
      scene('b', 'in_progress'),
      scene('c', 'in_progress'),
      scene('d', 'ready'),
    ]);
    assert.deepEqual(counts, { not_started: 1, in_progress: 2, ready: 1 });
  });
});

describe('toggleExclusiveFilter', () => {
  it('selects one status and replaces the previous one', () => {
    const notStarted = toggleExclusiveFilter(new Set<string>(), 'not_started');
    assert.deepEqual([...notStarted], ['not_started']);

    const inProgress = toggleExclusiveFilter(notStarted, 'in_progress');
    assert.deepEqual([...inProgress], ['in_progress']);
  });

  it('clears the filter when the same status is clicked again', () => {
    const selected = toggleExclusiveFilter(new Set(['not_started']), 'not_started');
    assert.equal(selected.size, 0);
  });
});
