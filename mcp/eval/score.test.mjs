import assert from 'node:assert/strict';
import test from 'node:test';

import { scoreBoard } from './score.mjs';

function node(id, label, { x = 0, y = 0, width = 160, height = 72, groupId } = {}) {
  return {
    id,
    type: 'rectangle',
    x,
    y,
    width,
    height,
    text: { text: label },
    ...(groupId ? { groupId } : {}),
  };
}

function edge(id, from, to, { label } = {}) {
  return {
    id,
    type: 'line',
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    startBinding: { elementId: from },
    endBinding: { elementId: to },
    ...(label ? { text: { text: label } } : {}),
  };
}

function board(elements) {
  return { id: 'board', title: 'test', elements };
}

test('passes a fully bound diagram', () => {
  const result = scoreBoard(
    board([node('a', 'A'), node('b', 'B', { x: 300 }), edge('e', 'a', 'b')]),
    { expectNodes: ['A', 'B'], expectEdges: [['A', 'B']] },
  );
  assert.equal(result.pass, true);
  assert.equal(result.stats.unboundEdges, 0);
});

test('requires both ends to be bound', () => {
  const free = {
    id: 'e',
    type: 'line',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    ],
  };
  const result = scoreBoard(board([node('a', 'A'), node('b', 'B', { x: 300 }), free]), {
    expectNodes: ['A', 'B'],
    expectEdges: [['A', 'B']],
  });
  assert.equal(result.pass, false);
  assert.equal(result.checks.edges.unbound, 1);
});

test('rejects duplicate nodes and an inflated element count', () => {
  const result = scoreBoard(board([node('a1', 'A'), node('a2', 'A'), node('b', 'B', { x: 300 })]), {
    expectNodes: ['A', 'B'],
    expectEdges: [],
  });
  assert.equal(result.pass, false);
  assert.deepEqual(result.checks.nodes.duplicate, ['a (2/1)']);
  assert.equal(result.checks.count.ok, false);
});

test('flags overlapping node boxes', () => {
  const result = scoreBoard(
    board([node('a', 'A'), node('b', 'B', { x: 20 }), edge('e', 'a', 'b')]),
    { expectNodes: ['A', 'B'], expectEdges: [['A', 'B']] },
  );
  assert.equal(result.pass, false);
  assert.equal(result.checks.layout.ok, false);
});

test('excludes seeded elements from expectations but not from overlap checks', () => {
  const seed = node('seed', 'Existing notes', { width: 800, height: 200 });
  const seededTask = { expectNodes: ['A'], expectEdges: [] };

  const clear = scoreBoard(
    board([seed, node('a', 'A', { x: 1000 })]),
    seededTask,
    { seedIds: ['seed'] },
  );
  assert.equal(clear.pass, true);

  const overlapping = scoreBoard(
    board([seed, node('a', 'A', { x: 120, y: 120 })]),
    seededTask,
    { seedIds: ['seed'] },
  );
  assert.equal(overlapping.pass, false);
  assert.equal(overlapping.checks.layout.ok, false);
});

test('ignores a task-allowed text annotation in the element count', () => {
  const task = {
    expectNodes: ['A', 'B'],
    expectEdges: [['A', 'B']],
    allowedTextLabels: ['Storage'],
  };
  const base = [node('a', 'A'), node('b', 'B', { x: 300 }), edge('e', 'a', 'b')];
  const annotation = {
    id: 't',
    type: 'text',
    x: 100,
    y: 20,
    text: { text: 'Storage' },
  };
  assert.equal(scoreBoard(board([...base, annotation]), task).pass, true);

  const stray = { ...annotation, id: 't2', text: { text: 'Not requested' } };
  const result = scoreBoard(board([...base, stray]), task);
  assert.equal(result.pass, false);
  assert.equal(result.checks.count.ok, false);
});

test('checks flow direction', () => {
  const result = scoreBoard(
    board([node('a', 'A'), node('b', 'B', { x: -300 })]),
    { expectNodes: ['A', 'B'], expectEdges: [], expectDirection: 'right' },
  );
  assert.equal(result.pass, true, 'no expected edges means no direction to check');

  const withEdge = scoreBoard(
    board([node('a', 'A', { x: 300 }), node('b', 'B'), edge('e', 'a', 'b')]),
    { expectNodes: ['A', 'B'], expectEdges: [['A', 'B']], expectDirection: 'right' },
  );
  assert.equal(withEdge.pass, false);
  assert.equal(withEdge.checks.direction.ok, false);
});
