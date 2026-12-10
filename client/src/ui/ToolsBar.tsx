import {
  ArrowUpRight,
  Circle,
  Eraser,
  Focus,
  Hand,
  Minus,
  MousePointer2,
  Square,
  Type,
  type LucideIcon,
} from 'lucide-react';

import { TOOLS, type Tool } from '@/tools';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

const ICONS: Record<Tool, LucideIcon> = {
  select: MousePointer2,
  hand: Hand,
  rectangle: Square,
  ellipse: Circle,
  line: Minus,
  arrow: ArrowUpRight,
  text: Type,
  eraser: Eraser,
};

interface ToolsBarProps {
  tool: Tool;
  onChange: (tool: Tool) => void;
  onCenterView: () => void;
}

export function ToolsBar({ tool, onChange, onCenterView }: ToolsBarProps) {
  return (
    <div className="fixed left-1/2 top-3 z-10 flex -translate-x-1/2 gap-1 rounded-lg border bg-background/95 p-1.5 shadow-md backdrop-blur">
      {TOOLS.map((def) => {
        const Icon = ICONS[def.id];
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
            aria-label="Center drawing"
            onClick={onCenterView}
          >
            <Focus className="h-5 w-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <span className="font-medium">Center drawing</span>
          <span className="ml-2 uppercase opacity-70">0</span>
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
