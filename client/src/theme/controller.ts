/**
 * App theme and canvas appearance preferences.
 *
 * Each preference is `system | light | dark`, defaults to `system`, and is
 * persisted in localStorage. `system` follows `prefers-color-scheme` live.
 */

import type { CanvasTheme } from './colors';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const APP_KEY = 'mori.theme.app';
const CANVAS_KEY = 'mori.theme.canvas';

function readPreference(key: string): ThemePreference {
  try {
    const value = window.localStorage.getItem(key);
    if (value === 'system' || value === 'light' || value === 'dark') return value;
  } catch {
    /* storage may be unavailable (private mode) */
  }
  return 'system';
}

function writePreference(key: string, value: ThemePreference): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function resolve(preference: ThemePreference, system: ResolvedTheme): ResolvedTheme {
  return preference === 'system' ? system : preference;
}

export class ThemeController {
  private appPreferenceValue: ThemePreference;
  private canvasPreferenceValue: ThemePreference;
  private system: ResolvedTheme;
  private readonly media = window.matchMedia('(prefers-color-scheme: dark)');
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.appPreferenceValue = readPreference(APP_KEY);
    this.canvasPreferenceValue = readPreference(CANVAS_KEY);
    this.system = this.media.matches ? 'dark' : 'light';
    this.media.addEventListener('change', this.onSystemChange);
    this.apply();
  }

  get appPreference(): ThemePreference {
    return this.appPreferenceValue;
  }

  get canvasPreference(): ThemePreference {
    return this.canvasPreferenceValue;
  }

  /** Resolved app theme (used by the `.dark` class). */
  get app(): ResolvedTheme {
    return resolve(this.appPreferenceValue, this.system);
  }

  /** Resolved canvas appearance (used by the renderer). */
  get canvas(): CanvasTheme {
    return resolve(this.canvasPreferenceValue, this.system);
  }

  setAppPreference(preference: ThemePreference): void {
    this.appPreferenceValue = preference;
    writePreference(APP_KEY, preference);
    this.apply();
    this.notify();
  }

  setCanvasPreference(preference: ThemePreference): void {
    this.canvasPreferenceValue = preference;
    writePreference(CANVAS_KEY, preference);
    this.apply();
    this.notify();
  }

  /** Subscribe to any preference/system change; invoked immediately. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    listener();
    return () => {
      this.listeners.delete(listener);
    };
  }

  private onSystemChange = (): void => {
    this.system = this.media.matches ? 'dark' : 'light';
    this.apply();
    this.notify();
  };

  private apply(): void {
    const app = this.app;
    const root = document.documentElement;
    root.classList.toggle('dark', app === 'dark');
    root.style.colorScheme = app;
    // Lets CSS paint the area behind the canvas to match its appearance.
    root.dataset.canvasTheme = this.canvas;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
