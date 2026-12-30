import assert from 'node:assert/strict';
import test from 'node:test';

import { arrangeElements, createRegion } from '../dist/workshop.js';

test('createRegion builds a grouped visual box with header metadata', () => {
  const { rectangle, header, result } = createRegion({
    label: 'Ideas', x: 100, y: 200, width: 400, height: 300,
  });
  assert.equal(rectangle.type, 'rectangle');
  assert.equal(header.type, 'text');
  assert.equal(header.text, 'Ideas');
  assert.equal(header.x, 100);
  assert.equal(header.y, 168);
  assert.equal(rectangle.groupId, header.groupId);
  assert.equal(rectangle.meta.regionId, result.groupId);
  assert.equal(rectangle.meta.regionLabel, 'Ideas');
  assert.equal(header.meta.regionId, result.groupId);
  assert.equal(header.meta.regionLabel, 'Ideas');
  assert.equal(rectangle.id, result.rectangleId);
  assert.equal(header.id, result.headerId);
  assert.deepEqual(result.bounds, { x: 100, y: 200, width: 400, height: 300 });

  const other = createRegion({ label: 'Other', x: 0, y: 0, width: 10, height: 10 });
  assert.notEqual(other.result.groupId, result.groupId);
});

test('arrangeElements packs ids in order into uniform cells with defaults', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 50, y: 50, width: 100, height: 80 },
    { id: 'b', type: 'rectangle', x: 0, y: 0, width: 200, height: 50 },
    { id: 'c', type: 'rectangle', x: 500, y: 500, width: 50, height: 120 },
  ];
  const result = arrangeElements(elements, { ids: ['a', 'b', 'c'], x: 20, y: 40 });
  // n=3 → columns=ceil(sqrt(3))=2; maxW=200, maxH=120, gap=20 →
  // cells 220×140: a→(20,40), b→(240,40), c→(20,180).
  assert.deepEqual(result.placed, [
    { id: 'a', x: 20, y: 40 },
    { id: 'b', x: 240, y: 40 },
    { id: 'c', x: 20, y: 180 },
  ]);
});

test('arrangeElements honours explicit columns/gaps and fails loudly on bad ids', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 80 },
    { id: 'b', type: 'rectangle', x: 0, y: 0, width: 120, height: 60 },
  ];
  const result = arrangeElements(elements, {
    ids: ['b', 'a'], x: 0, y: 0, columns: 1, gapX: 10, gapY: 5,
  });
  // Uniform cells: maxW=120, maxH=80, gapY=5 → cell height 85.
  assert.deepEqual(result.placed, [
    { id: 'b', x: 0, y: 0 },
    { id: 'a', x: 0, y: 85 },
  ]);
  assert.throws(() => arrangeElements(elements, { ids: ['missing'], x: 0, y: 0 }), /missing/);
  assert.throws(() => arrangeElements(elements, { ids: [], x: 0, y: 0 }), /ids/);
  assert.throws(() => arrangeElements(elements, { ids: ['a'], x: 0, y: 0, columns: 0 }), /columns/);
});

test('arrangeElements rejects duplicate ids', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 },
    { id: 'b', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 },
  ];
  assert.throws(() => arrangeElements(elements, { ids: ['a', 'b', 'a'], x: 0, y: 0 }), /duplicate id: a/);
});

test('arrangeElements rejects negative or non-finite gaps', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 },
  ];
  assert.throws(() => arrangeElements(elements, { ids: ['a'], x: 0, y: 0, gapX: -1 }), /gapX/);
  assert.throws(() => arrangeElements(elements, { ids: ['a'], x: 0, y: 0, gapX: NaN }), /gapX/);
  assert.throws(() => arrangeElements(elements, { ids: ['a'], x: 0, y: 0, gapY: -0.5 }), /gapY/);
  assert.throws(() => arrangeElements(elements, { ids: ['a'], x: 0, y: 0, gapY: Infinity }), /gapY/);
});

test('arrangeElements clones selected elements without mutating input', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 5, y: 5, width: 10, height: 10 },
    { id: 'b', type: 'rectangle', x: 50, y: 50, width: 20, height: 20 },
  ];
  const snapshot = structuredClone(elements);
  const result = arrangeElements(elements, { ids: ['a'], x: 100, y: 100 });
  assert.equal(result.elements.length, 1);
  assert.equal(result.elements[0].x, 100);
  assert.deepEqual(elements, snapshot);
  assert.equal(elements.length, 2);
  assert.deepEqual(result.bounds, { x: 100, y: 100, width: 10, height: 10 });
});

test('arrangeElements sizes cells and bounds from rotated footprints', () => {
  const elements = [
    { id: 'rot', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, rotation: 90 },
    { id: 'plain', type: 'rectangle', x: 0, y: 0, width: 40, height: 40 },
  ];
  // Rotated 100×50 box has a 50×100 AABB; maxW=50, maxH=100, gap=20 →
  // uniform cells 70×120 with columns=1.
  const result = arrangeElements(elements, {
    ids: ['rot', 'plain'], x: 10, y: 20, columns: 1,
  });
  assert.deepEqual(result.placed, [
    { id: 'rot', x: 10, y: 20 },
    { id: 'plain', x: 10, y: 140 },
  ]);
  assert.deepEqual(result.bounds, { x: 10, y: 20, width: 50, height: 160 });
  // Stored geometry stays unrotated in size and keeps its rotation.
  assert.equal(result.elements[0].width, 100);
  assert.equal(result.elements[0].height, 50);
  assert.equal(result.elements[0].rotation, 90);
});
