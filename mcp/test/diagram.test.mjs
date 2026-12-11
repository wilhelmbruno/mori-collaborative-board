import assert from 'node:assert/strict';
import test from 'node:test';

import { buildDiagram, normalizeSpec } from '../dist/diagram.js';

function nodeBoxes(result) {
  const boxes = new Map();
  for (const [key, element] of result.nodes) {
    boxes.set(key, {
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
    });
  }
  return boxes;
}

test('long connector labels widen the rank gap', () => {
  const spec = normalizeSpec({
    direction: 'right',
    nodes: ['User', 'Client', 'Authorization Server', 'Resource Server'],
    edges: [
      ['User', 'Client', 'start login'],
      ['Client', 'Authorization Server', 'GET /authorize'],
      ['Authorization Server', 'Client', 'POST /token (code)'],
      ['Client', 'Resource Server', 'GET /resource (Bearer)'],
    ],
  });
  const result = buildDiagram(spec, { x: 0, y: 0 });
  const boxes = nodeBoxes(result);
  const client = boxes.get('client');
  const auth = boxes.get('authorization-server');
  const resource = boxes.get('resource-server');
  assert.ok(client && auth && resource);
  assert.ok(
    auth.x - (client.x + client.width) >= 180,
    'the first rank gap fits a long connector label',
  );
  assert.ok(
    resource.x - (auth.x + auth.width) >= 180,
    'every right-flow rank gap is widened',
  );
});

test('edges sharing a side are fanned out', () => {
  const spec = normalizeSpec({
    direction: 'right',
    nodes: ['Web Client', 'App Server', 'Redis Cache', 'Database'],
    edges: [
      ['Web Client', 'App Server', 'HTTP/HTTPS'],
      ['App Server', 'Redis Cache', 'Cache'],
      ['App Server', 'Database', 'SQL'],
    ],
  });
  const result = buildDiagram(spec, { x: 0, y: 0 });
  const appServer = result.nodes.get('app-server');
  assert.ok(appServer);
  const startYs = result.edges
    .filter((edge) => edge.startBinding?.elementId === appServer.id)
    .map((edge) => edge.points[0].y);
  assert.equal(startYs.length, 2);
  assert.equal(new Set(startYs).size, 2, `start points differ (got ${startYs.join(', ')})`);
});

test('ellipse fan-out anchors stay on the curve', () => {
  const spec = normalizeSpec({
    direction: 'right',
    nodes: [
      { label: 'Hub', shape: 'ellipse' },
      'Left output',
      'Right output',
    ],
    edges: [
      ['Hub', 'Left output'],
      ['Hub', 'Right output'],
    ],
  });
  const result = buildDiagram(spec, { x: 0, y: 0 });
  const hub = result.nodes.get('hub');
  assert.ok(hub);
  const anchors = result.edges
    .filter((edge) => edge.startBinding?.elementId === hub.id)
    .map((edge) => edge.startBinding.anchor);
  assert.equal(anchors.length, 2);
  for (const anchor of anchors) {
    assert.ok(anchor, 'fan-out edges carry an anchor');
    const distance = Math.hypot(anchor.x - 0.5, anchor.y - 0.5);
    assert.ok(Math.abs(distance - 0.5) < 1e-9, `anchor is on the ellipse (${distance})`);
  }
});

test('barycenter ordering removes a crossed rank', () => {
  const spec = normalizeSpec({
    direction: 'right',
    nodes: ['Left top', 'Left bottom', 'Right top', 'Right bottom'],
    edges: [
      ['Left top', 'Right bottom'],
      ['Left bottom', 'Right top'],
    ],
  });
  const result = buildDiagram(spec, { x: 0, y: 0 });
  const uncrossed =
    (result.ranks[0].join(',') === 'left-bottom,left-top' &&
      result.ranks[1].join(',') === 'right-top,right-bottom') ||
    (result.ranks[0].join(',') === 'left-top,left-bottom' &&
      result.ranks[1].join(',') === 'right-bottom,right-top');
  assert.ok(
    uncrossed,
    `ranks are reordered to remove the crossing (${result.ranks
      .map((lane) => lane.join('/'))
      .join(' | ')})`,
  );
});
