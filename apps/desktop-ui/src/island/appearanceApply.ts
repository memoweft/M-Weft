export interface AppearanceValue {
  theme: 'system' | 'light' | 'dark';
  accent: string;
  accentLight?: string;
  accentDark?: string;
  themePreset?: string;
  themePresetLight?: string;
  themePresetDark?: string;
  font?: string;
  fontLight?: string;
  fontDark?: string;
  backgroundLight?: string;
  backgroundDark?: string;
  foregroundLight?: string;
  foregroundDark?: string;
  uiFontSize?: string | number;
  fontSize?: string | number;
  codeFontSize?: string | number;
  contrast?: string | number;
  separateModes?: boolean;
  translucentSidebar?: boolean;
  fullWidth?: boolean;
  pointerCursor?: boolean;
  diffMarkers?: string;
  [key: string]: unknown;
}

const FONT_FAMILIES: Record<string, string> = {
  system: 'var(--wm-font-family-body)',
  serif: 'Georgia, "Noto Serif CJK SC", "SimSun", serif',
  mono: 'var(--wm-font-family-mono)',
};

export function previewContrastVars(rawContrast: string | number | undefined): void {
  const root = document.documentElement;
  const theme = root.dataset.theme === 'dark' ? 'dark' : 'light';
  const c = Number(rawContrast ?? 60);
  const secPct = theme === 'dark' ? 52 + c * 0.34 : 42 + c * 0.42;
  const mutPct = theme === 'dark' ? 36 + c * 0.32 : 30 + c * 0.36;
  const linePct = theme === 'dark' ? 8 + c * 0.09 : 7 + c * 0.14;
  root.style.setProperty('--ink-secondary', `color-mix(in srgb, var(--ink) ${secPct.toFixed(1)}%, var(--canvas))`);
  root.style.setProperty('--ink-muted', `color-mix(in srgb, var(--ink) ${mutPct.toFixed(1)}%, var(--canvas))`);
  root.style.setProperty('--line', `color-mix(in srgb, var(--ink) ${linePct.toFixed(1)}%, transparent)`);
}

export function applyAppearanceTokens(value: AppearanceValue, theme: 'light' | 'dark'): void {
  const root = document.documentElement;
  const suffix = theme === 'dark' ? 'Dark' : 'Light';
  const fontSize = value.fontSize ?? 15;
  const uiFontSize = value.uiFontSize || 14;
  const codeFontSize = value.codeFontSize ?? 13;

  root.style.setProperty('--text-size', `${fontSize}px`);
  root.style.setProperty('--ui-size', `${uiFontSize}px`);
  root.style.setProperty('--code-size', `${codeFontSize}px`);
  root.style.fontSize = `${uiFontSize}px`;

  const fontChoice = String(value.separateModes ? value[`font${suffix}`] : value.font);
  root.style.fontFamily = FONT_FAMILIES[fontChoice] ?? FONT_FAMILIES.system ?? '';

  const accentChoice = value.separateModes === false ? value.accent : String(value[`accent${suffix}`] ?? value.accent);
  root.dataset.accent = accentChoice || 'neutral';

  const preset = String(value.separateModes ? value[`themePreset${suffix}`] : value.themePreset);
  const explicitBg = String(value[`background${suffix}`] ?? '');
  const background = explicitBg || (preset === 'paper' ? (theme === 'dark' ? '#151820' : '#f6f1e7') : '');
  const foreground = String(value[`foreground${suffix}`] ?? '');

  if (background) root.style.setProperty('--appearance-background', background);
  else root.style.removeProperty('--appearance-background');

  if (foreground) root.style.setProperty('--appearance-foreground', foreground);
  else root.style.removeProperty('--appearance-foreground');

  for (const key of [
    '--canvas',
    '--surface',
    '--surface-soft',
    '--ink',
    '--ink-secondary',
    '--ink-muted',
    '--line',
    '--appearance-secondary',
    '--appearance-muted',
    '--appearance-line',
  ]) {
    root.style.removeProperty(key);
  }

  if (background) {
    root.style.setProperty('--canvas', background);
    root.style.setProperty(
      '--surface',
      `color-mix(in srgb, var(--ink) ${theme === 'dark' ? '5%' : '3%'}, ${background})`,
    );
    root.style.setProperty(
      '--surface-soft',
      `color-mix(in srgb, var(--ink) ${theme === 'dark' ? '10%' : '7%'}, ${background})`,
    );
  }
  if (foreground) root.style.setProperty('--ink', foreground);

  if (foreground || String(value.contrast ?? '60') !== '60') {
    previewContrastVars(value.contrast);
    root.style.setProperty('--appearance-secondary', root.style.getPropertyValue('--ink-secondary'));
    root.style.setProperty('--appearance-muted', root.style.getPropertyValue('--ink-muted'));
    root.style.setProperty('--appearance-line', root.style.getPropertyValue('--line'));
  }

  root.toggleAttribute('data-translucent-sidebar', value.translucentSidebar === true);
  root.toggleAttribute('data-page-full-width', value.fullWidth === true);
  root.toggleAttribute('data-pointer-cursor', value.pointerCursor === true);
  if (value.diffMarkers) root.dataset.diffMarkers = value.diffMarkers;

  globalThis.dispatchEvent(new CustomEvent('weftmate:appearance', { detail: { ...value } }));
}

export function resolveComputedHex(kind: 'background' | 'foreground'): string {
  const style = getComputedStyle(document.documentElement);
  const resolved = kind === 'background' ? style.backgroundColor : style.color;
  const parts = resolved.match(/\d+/g);
  if (!parts || parts.length < 3) return kind === 'background' ? '#ffffff' : '#171a21';
  return (
    '#' +
    parts
      .slice(0, 3)
      .map((n) => Number(n).toString(16).padStart(2, '0'))
      .join('')
  );
}
