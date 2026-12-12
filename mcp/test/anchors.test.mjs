import assert from 'node:assert/strict';
import test from 'node:test';

import { attachmentPoint, reflowConnectors } from '../dist/anchors.js';

function near(point, x, y, epsilon = 1e-9) {
  return point && Math.abs(point.x - x) <= epsilon && Math.abs(point.y - y) <= epsilon;
}

const rotated = {
  id: 'r',
  type: 'rectangle',
  x: 0,
  y: 0,
  width: 100,
  height: 50,
  rotation: 90,
};

test('auto attachment lands on the rotated outline', () => {
  // Aiming from due right at a 90°-rotated 100×50 box: the unrotated outline
  // point is (100, 25), which rotates to (75, 25).
  const point = attachmentPoint(rotated, { x: 200, y: 25 });
  assert.ok(near(point, 75, 25), `expected (75, 25), got ${JSON.stringify(point)}`);
});

test('a pinned side rotates with the target', () => {
  // The local right-edge midpoint (100, 25) rotates to (50, 75).
  const point = attachmentPoint(rotated, { x: 200, y: 25 }, 'right');
  assert.ok(near(point, 50, 75), `expected (50, 75), got ${JSON.stringify(point)}`);
});

test('reflow moves a bound connector onto the rotated target', () => {
  const line = {
    id: 'l',
    type: 'line',
    points: [
      { x: 300, y: 25 },
      { x: 0, y: 0 },
    ],
    endBinding: { elementId: 'r' },
  };
  const changed = reflowConnectors({ elements: [rotated, line] });
  assert.equal(changed.length, 1);
  const end = changed[0].points[1];
  assert.ok(near(end, 75, 25), `expected (75, 25), got ${JSON.stringify(end)}`);
});
