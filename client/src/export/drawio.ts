/**
 * draw.io (diagrams.net) export.
 *
 * Maps the native board model onto a minimal `mxfile`/`mxGraphModel` document.
 * Group membership is flattened and label layout uses draw.io's own wrapping;
 * the output is an editable diagram, not a pixel-perfect copy.
 */

import type {
  Arrowhead,
  Board,
  Element,
  Ellipse,
  Line,
  Rectangle,
  Text,
  TextStyle,
} from '../model/board';
import {
  CANVAS_BACKGROUND,
  TEXT_COLOR,
  transformFill,
  transformStroke,
  type CanvasTheme,
} from '../theme/colors';
import { resolveDrawingFont } from '../fonts';

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

/** draw.io stores HTML labels in `value`; newlines become `<br>`. */
function htmlValue(text: string): string {
  return esc(text).replace(/\n/g, '&lt;br&gt;');
}

function strokeColor(element: Element, theme: CanvasTheme): string {
  const color = element.stroke?.color;
  return color && color !== 'transparent' ? transformStroke(color, theme) : 'none';
}

function fillColor(element: Element, theme: CanvasTheme): string {
  const color = element.fill?.color;
  return color && color !== 'transparent' ? transformFill(color, theme) : 'none';
}

function opacityStyles(element: Element): string[] {
  const parts: string[] = [];
  if (element.fill?.opacity !== undefined && element.fill.opacity < 1) {
    parts.push(`fillOpacity=${element.fill.opacity}`);
  }
  if (element.stroke?.opacity !== undefined && element.stroke.opacity < 1) {
    parts.push(`strokeOpacity=${element.stroke.opacity}`);
  }
  return parts;
}

function labelStyles(text: TextStyle | undefined, theme: CanvasTheme): string[] {
  if (!text) return [];
  return [
    `fontSize=${text.fontSize ?? 20}`,
    `fontFamily=${resolveDrawingFont(text.fontFamily)}`,
    `fontColor=${TEXT_COLOR[theme]}`,
  ];
}

function shapeStyle(
  element: Rectangle | Ellipse,
  kind: 'rectangle' | 'ellipse',
  theme: CanvasTheme,
): string {
  return (
    [
      kind === 'ellipse' ? 'ellipse' : 'rounded=0',
      'whiteSpace=wrap',
      'html=1',
      `fillColor=${fillColor(element, theme)}`,
      `strokeColor=${strokeColor(element, theme)}`,
      `strokeWidth=${element.stroke?.width ?? 2}`,
      'align=center',
      'verticalAlign=middle',
      ...opacityStyles(element),
      ...labelStyles(element.text, theme),
    ].join(';') + ';'
  );
}

function arrowStyle(arrow: Arrowhead | undefined): string {
  switch (arrow) {
    case 'solid':
      return 'classic';
    case 'open':
      return 'open';
    case 'diamond':
      return 'diamond';
    case 'circle':
      return 'oval';
    default:
      return 'none';
  }
}

function lineStyle(line: Line, theme: CanvasTheme): string {
  return (
    [
      `startArrow=${arrowStyle(line.startArrowhead)}`,
      `endArrow=${arrowStyle(line.endArrowhead)}`,
      `startFill=${line.startArrowhead === 'open' ? 0 : 1}`,
      `endFill=${line.endArrowhead === 'open' ? 0 : 1}`,
      `strokeColor=${strokeColor(line, theme)}`,
      `strokeWidth=${line.stroke?.width ?? 2}`,
      'rounded=0',
      'html=1',
      `labelBackgroundColor=${CANVAS_BACKGROUND[theme]}`,
      ...labelStyles(line.text, theme),
    ].join(';') + ';'
  );
}

function textStyle(text: Text, theme: CanvasTheme): string {
  const color = text.stroke?.color
    ? transformStroke(text.stroke.color, theme)
    : TEXT_COLOR[theme];
  return (
    [
      'text',
      'html=1',
      'align=left',
      'verticalAlign=top',
      'whiteSpace=wrap',
      `fontSize=${text.fontSize ?? 20}`,
      `fontFamily=${resolveDrawingFont(text.fontFamily)}`,
      `fontColor=${color}`,
    ].join(';') + ';'
  );
}

function vertexCell(
  id: string,
  value: string,
  style: string,
  x: number,
  y: number,
  width: number,
  height: number,
): string {
  return `<mxCell id="${esc(id)}" value="${htmlValue(value)}" style="${esc(style)}" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${width}" height="${height}" as="geometry"/></mxCell>`;
}

function edgeCell(id: string, value: string, style: string, line: Line): string {
  const [from, to] = line.points;
  return `<mxCell id="${esc(id)}" value="${htmlValue(value)}" style="${esc(style)}" edge="1" parent="1"><mxGeometry relative="1" as="geometry"><mxPoint x="${from.x}" y="${from.y}" as="sourcePoint"/><mxPoint x="${to.x}" y="${to.y}" as="targetPoint"/></mxGeometry></mxCell>`;
}

function textSize(text: Text): { width: number; height: number } {
  const size = text.fontSize ?? 20;
  const lines = text.text.split('\n');
  return {
    width: text.width ?? Math.max(40, Math.max(...lines.map((line) => line.length)) * size * 0.55),
    height: text.height ?? Math.max(size * 1.5, lines.length * size * 1.25),
  };
}

/** Serialize a board as a `.drawio` XML document. */
export function boardToDrawio(board: Board, theme: CanvasTheme = 'light'): string {
  const cells: string[] = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];

  for (const element of board.elements) {
    const id = `cell-${element.id}`;
    switch (element.type) {
      case 'rectangle':
        cells.push(
          vertexCell(
            id,
            element.text?.text ?? '',
            shapeStyle(element, 'rectangle', theme),
            element.x,
            element.y,
            element.width,
            element.height,
          ),
        );
        break;
      case 'ellipse':
        cells.push(
          vertexCell(
            id,
            element.text?.text ?? '',
            shapeStyle(element, 'ellipse', theme),
            element.x,
            element.y,
            element.width,
            element.height,
          ),
        );
        break;
      case 'line':
        cells.push(edgeCell(id, element.text?.text ?? '', lineStyle(element, theme), element));
        break;
      case 'text': {
        const { width, height } = textSize(element);
        cells.push(vertexCell(id, element.text, textStyle(element, theme), element.x, element.y, width, height));
        break;
      }
      case 'freehand':
        break; // deferred in v1
    }
  }

  const title = esc(board.title || 'Page-1');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<mxfile host="mori" modified="${new Date().toISOString()}" agent="mori" version="1" type="device">` +
    `<diagram id="${esc(board.id)}" name="${title}">` +
    `<mxGraphModel dx="1422" dy="794" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" background="${CANVAS_BACKGROUND[theme]}" math="0" shadow="0">` +
    `<root>${cells.join('')}</root>` +
    '</mxGraphModel></diagram></mxfile>'
  );
}
