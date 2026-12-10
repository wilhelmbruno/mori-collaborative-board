import type { ThemePreference } from '@/theme/controller';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface AppearanceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  appTheme: ThemePreference;
  canvasTheme: ThemePreference;
  onAppThemeChange: (theme: ThemePreference) => void;
  onCanvasThemeChange: (theme: ThemePreference) => void;
}

const OPTIONS: { id: ThemePreference; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];

function PreferenceGroup({
  label,
  ariaPrefix,
  value,
  onChange,
}: {
  label: string;
  ariaPrefix: string;
  value: ThemePreference;
  onChange: (theme: ThemePreference) => void;
}) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{label}</p>
      <div className="grid grid-cols-3 gap-2">
        {OPTIONS.map((option) => (
          <Button
            key={option.id}
            type="button"
            variant={value === option.id ? 'secondary' : 'outline'}
            aria-pressed={value === option.id}
            aria-label={`${ariaPrefix}: ${option.label}`}
            onClick={() => onChange(option.id)}
          >
            {option.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function AppearanceDialog({
  open,
  onOpenChange,
  appTheme,
  canvasTheme,
  onAppThemeChange,
  onCanvasThemeChange,
}: AppearanceDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[380px]">
        <DialogHeader>
          <DialogTitle>Appearance</DialogTitle>
          <DialogDescription>
            System follows your device setting. Choices are saved in this browser.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5 py-2">
          <PreferenceGroup
            label="App theme"
            ariaPrefix="App theme"
            value={appTheme}
            onChange={onAppThemeChange}
          />
          <PreferenceGroup
            label="Canvas"
            ariaPrefix="Canvas"
            value={canvasTheme}
            onChange={onCanvasThemeChange}
          />
        </div>

        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
