import { Focus, ZoomIn, ZoomOut } from 'lucide-react';

import { type Tool, type ToolDef } from '@/tools';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface ToolsBarProps {
  tool: Tool;
  tools: readonly ToolDef[];
  onChange: (tool: Tool) => void;
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onFitView: () => void;
}

export function ToolsBar({
  tool,
  tools,
  onChange,
  zoom,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onFitView,
}: ToolsBarProps) {
  const percent = Math.round(zoom * 100);
  // Zoom shortcuts use the platform modifier, never a bare `-`/`+` (those keep
  // their z-order meaning).
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  return (
    <div className="fixed left-1/2 top-3 z-10 flex -translate-x-1/2 gap-1 rounded-lg border bg-background/95 p-1.5 shadow-md backdrop-blur">
      {tools.map((def) => {
        const Icon = def.icon;
        const active = def.id === tool;
        return (
          <Tooltip key={def.id}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant={active ? 'secondary' : 'ghost'}
                size="icon"
                aria-label={def.label}
                aria-pressed={active}
                onClick={() => onChange(def.id)}
              >
                <Icon className="h-5 w-5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <span className="font-medium">{def.label}</span>
              <span className="ml-2 uppercase opacity-70">{def.key}</span>
            </TooltipContent>
          </Tooltip>
        );
      })}

      <div className="mx-1 h-6 self-center border-l" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Zoom out"
            disabled={zoom <= 0.25}
            onClick={onZoomOut}
          >
            <ZoomOut className="h-5 w-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <span className="font-medium">Zoom out</span>
          <span className="ml-2 uppercase opacity-70">{mod} −</span>
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="min-w-[2.75rem] px-1 text-xs tabular-nums"
            aria-label={`Reset zoom ${percent}%`}
            onClick={onResetZoom}
          >
            {percent}%
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <span className="font-medium">Reset zoom</span>
          <span className="ml-2 uppercase opacity-70">100%</span>
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Zoom in"
            disabled={zoom >= 1}
            onClick={onZoomIn}
          >
            <ZoomIn className="h-5 w-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <span className="font-medium">Zoom in</span>
          <span className="ml-2 uppercase opacity-70">{mod} +</span>
        </TooltipContent>
      </Tooltip>

      <div className="mx-1 h-6 self-center border-l" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Fit drawing"
            onClick={onFitView}
          >
            <Focus className="h-5 w-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <span className="font-medium">Fit drawing</span>
          <span className="ml-2 uppercase opacity-70">0</span>
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
