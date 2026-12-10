/** Export orchestration: choose a format, build the file, trigger a download. */

import type { BoardCanvas } from '../canvas';
import { boardToDrawio } from './drawio';
import { exportPng } from './png';

export type ExportFormat = 'json' | 'png' | 'drawio';

function safeName(title: string): string {
  return (
    (title || 'mori-board')
      .replace(/[^a-z0-9_-]+/gi, '-')
      .replace(/^-+|-+$/g, '') || 'mori-board'
  );
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** Export the current board in the requested format. */
export async function exportBoard(
  canvas: BoardCanvas,
  format: ExportFormat,
): Promise<void> {
  const board = canvas.getBoard();
  const name = safeName(board.title);

  if (format === 'json') {
    const blob = new Blob([JSON.stringify(board, null, 2)], {
      type: 'application/json',
    });
    download(blob, `${name}.mori.json`);
    return;
  }

  if (format === 'drawio') {
    const blob = new Blob([boardToDrawio(board, canvas.getCanvasTheme())], {
      type: 'application/xml',
    });
    download(blob, `${name}.drawio`);
    return;
  }

  download(await exportPng(canvas), `${name}.png`);
}
