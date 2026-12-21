import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AppearanceValue,
  previewContrastVars,
  resolveComputedHex,
} from './appearanceApply';
import { SegmentedChoice, SettingsGroup, SettingsRow } from './SettingsControls';

export interface AppearanceMountOptions {
  readonly get: () => AppearanceValue;
  readonly set: (patch: Partial<AppearanceValue>) => Promise<void> | void;
  readonly toast?: (msg: string, isError?: boolean) => void;
  readonly onlyTheme?: boolean;
}

const ACCENT_SWATCHES: ReadonlyArray<readonly [string, string, string]> = [
  ['neutral', '石墨', '#383735'],
  ['blue', '海蓝', '#2563eb'],
  ['green', '松绿', '#15803d'],
  ['purple', '星紫', '#7c3aed'],
];

const THEME_MODES: ReadonlyArray<readonly ['system' | 'light' | 'dark', string]> = [
  ['system', '跟随系统'],
  ['light', '浅色'],
  ['dark', '深色'],
];

const ACCENT_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['neutral', '石墨'],
  ['blue', '蓝色'],
  ['green', '松绿'],
  ['purple', '紫色'],
];

const FONT_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['system', '系统'],
  ['serif', '衬线'],
  ['mono', '等宽'],
];

const MOTION_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['system', '系统'],
  ['reduce', '开启'],
  ['full', '关闭'],
];

const DIFF_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['color', '颜色'],
  ['sign', '+/−'],
];

interface ReplyMotionGlobal {
  preference?: string;
  setPreference?: (v: string) => void;
}

export function AppearancePanel({ options }: { readonly options: AppearanceMountOptions }) {
  const [value, setValue] = useState<AppearanceValue>(() => options.get());
  const [motionPref, setMotionPref] = useState<string>(
    () => ((globalThis as unknown as { WeftReplyMotion?: ReplyMotionGlobal }).WeftReplyMotion?.preference ?? 'system'),
  );
  const [contrastDraft, setContrastDraft] = useState<string>(() => String(options.get().contrast ?? '60'));

  const contrastRafRef = useRef(0);
  const contrastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optsRef = useRef(options);
  optsRef.current = options;

  const syncFromStore = useCallback(() => {
    const next = optsRef.current.get();
    setValue({ ...next });
    setContrastDraft(String(next.contrast ?? '60'));
    const motion = (globalThis as unknown as { WeftReplyMotion?: ReplyMotionGlobal }).WeftReplyMotion;
    if (motion?.preference) setMotionPref(motion.preference);
  }, []);

  useEffect(() => {
    const onAppearance = () => syncFromStore();
    const onMotion = () => syncFromStore();
    globalThis.addEventListener('weftmate:appearance', onAppearance);
    globalThis.addEventListener('weft-reply-motion-change', onMotion);
    return () => {
      globalThis.removeEventListener('weftmate:appearance', onAppearance);
      globalThis.removeEventListener('weft-reply-motion-change', onMotion);
      if (contrastRafRef.current) cancelAnimationFrame(contrastRafRef.current);
      if (contrastTimerRef.current) clearTimeout(contrastTimerRef.current);
    };
  }, [syncFromStore]);

  const currentMode = (): 'Light' | 'Dark' =>
    document.documentElement.dataset.theme === 'dark' ? 'Dark' : 'Light';

  const save = useCallback(
    async (rawPatch: Partial<AppearanceValue>) => {
      const current = optsRef.current.get();
      const mode = currentMode();
      const patch: Partial<AppearanceValue> = { ...rawPatch };

      if (patch.separateModes === false) {
        for (const key of ['themePreset', 'accent', 'font', 'background', 'foreground'] as const) {
          const rawActive = current[`${key}${mode}`] ?? current[key];
          const active = typeof rawActive === 'string' ? rawActive : '';
          patch[`${key}Light`] = active;
          patch[`${key}Dark`] = active;
          if (key === 'themePreset' || key === 'accent' || key === 'font') {
            patch[key] = active;
          }
        }
      }
      if (!current.separateModes) {
        for (const key of ['background', 'foreground'] as const) {
          const keyed = `${key}${mode}`;
          const rawVal = patch[keyed];
          if (typeof rawVal === 'string') {
            patch[`${key}Light`] = rawVal;
            patch[`${key}Dark`] = rawVal;
          }
        }
      }
      try {
        await optsRef.current.set(patch);
        syncFromStore();
      } catch {
        syncFromStore();
        optsRef.current.toast?.('外观暂时无法保存，请重试。', true);
      }
    },
    [syncFromStore],
  );

  const mode = currentMode();
  const activeAccent =
    value.separateModes === false
      ? value.accent
      : String(value[`accent${mode}`] ?? value.accent ?? 'neutral');
  const activePreset = String(value[`themePreset${mode}`] ?? value.themePreset ?? 'default');
  const activeFont = String(value[`font${mode}`] ?? value.font ?? 'system');
  const activeBg = String(value[`background${mode}`] || resolveComputedHex('background'));
  const activeFg = String(value[`foreground${mode}`] || resolveComputedHex('foreground'));

  const savePerMode = (key: 'themePreset' | 'accent' | 'font', next: string) => {
    const patch: Partial<AppearanceValue> = { [`${key}${mode}`]: next };
    if (!value.separateModes) {
      patch[key] = next;
      patch[`${key}Light`] = next;
      patch[`${key}Dark`] = next;
    }
    void save(patch);
  };

  const commitNumber = (key: 'uiFontSize' | 'fontSize' | 'codeFontSize', raw: string) => {
    const parsed = Number(raw.trim());
    const defaults = (
      globalThis as unknown as {
        WeftUiCore?: { appearanceDefaults?: Record<string, string | number> };
      }
    ).WeftUiCore?.appearanceDefaults;
    const fallback = Number(defaults?.[key] ?? 14);
    const clamped = raw.trim() && Number.isFinite(parsed) ? Math.min(24, Math.max(10, Math.round(parsed))) : fallback;
    if (String(clamped) !== String(value[key])) {
      void save({ [key]: String(clamped) });
    }
  };

  return (
    <div data-react-appearance="true">
      <SettingsGroup title="视觉风格">
        <SettingsRow
          title="主题外观"
          description="选择浅色、深色或自动跟随系统外观"
          className="appearance-mode-row"
        >
          <div className="settings-segmented appearance-modes" role="group" aria-label="颜色模式">
            {THEME_MODES.map(([modeVal, label]) => (
              <button
                key={modeVal}
                type="button"
                data-value={modeVal}
                aria-pressed={value.theme === modeVal}
                onClick={() => void save({ theme: modeVal })}
              >
                <span className="appearance-thumbnail" data-mode={modeVal} aria-hidden="true">
                  <span className="appearance-mini-rail">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="appearance-mini-chat">
                    <i />
                    <i />
                    <i />
                    <span />
                  </span>
                </span>
                {label}
                <svg className="wm-icon" width={16} height={16} viewBox="0 0 24 24" aria-hidden="true">
                  <use href="/personal/v1/ui/icons.svg#allow" />
                </svg>
              </button>
            ))}
          </div>
        </SettingsRow>

        {!options.onlyTheme && (
          <SettingsRow
            title="主题强调色"
            description="用于按钮、选中态与深度思考高亮"
            className="appearance-accent-row"
          >
            <div className="appearance-swatches" role="group" aria-label="主题强调色">
              {ACCENT_SWATCHES.map(([id, label, hex]) => {
                const selected = activeAccent === id;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`appearance-swatch${selected ? ' is-selected' : ''}`}
                    data-accent={id}
                    aria-pressed={selected}
                    onClick={() => {
                      const patch: Partial<AppearanceValue> = value.separateModes
                        ? { [`accent${mode}`]: id }
                        : { accent: id, accentLight: id, accentDark: id };
                      void save(patch);
                    }}
                  >
                    <span className="appearance-swatch-dot" style={{ backgroundColor: hex }} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </SettingsRow>
        )}
      </SettingsGroup>

      {!options.onlyTheme && (
        <>
          <SettingsGroup title="交互与阅读">
            <SettingsRow
              title="使用指针光标"
              description="悬停在可点击的控件上时显示手形指针。"
              htmlFor="appearance-pointerCursor"
            >
              <input
                type="checkbox"
                id="appearance-pointerCursor"
                className="wm-switch settings-switch"
                role="switch"
                aria-label="使用指针光标"
                checked={value.pointerCursor === true}
                onChange={(e) => void save({ pointerCursor: e.target.checked })}
              />
            </SettingsRow>

            <SettingsRow title="减少动态效果" description="减少动画效果，或跟随系统设置。">
              <SegmentedChoice
                label="减少动态效果"
                value={motionPref}
                options={MOTION_OPTIONS}
                onChange={(next) => {
                  try {
                    const rm = (globalThis as unknown as { WeftReplyMotion?: ReplyMotionGlobal })
                      .WeftReplyMotion;
                    rm?.setPreference?.(next);
                    setMotionPref(next);
                  } catch {
                    optsRef.current.toast?.('动态效果偏好未保存，请重试。');
                  }
                }}
              />
            </SettingsRow>

            {(
              [
                ['uiFontSize', '界面字号', '调整菜单、设置与控件的文字大小。'],
                ['fontSize', '内容字号', '调整对话正文与输入文字大小。'],
                ['codeFontSize', '代码字号', '调整代码块与行内代码。'],
              ] as const
            ).map(([key, label, help]) => (
              <SettingsRow key={key} title={label} description={help} htmlFor={`appearance-${key}`}>
                <div className="appearance-number">
                  <input
                    type="number"
                    min={10}
                    max={24}
                    step={1}
                    id={`appearance-${key}`}
                    aria-label={label}
                    defaultValue={String(value[key] ?? 14)}
                    key={`${key}-${String(value[key] ?? 14)}`}
                    onBlur={(e) => commitNumber(key, e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.currentTarget.blur();
                      }
                    }}
                  />
                  <span className="muted">px</span>
                </div>
              </SettingsRow>
            ))}

            <SettingsRow title="差异标记" description="审查改动时使用颜色，或为增删行显示 + 和 −。">
              <SegmentedChoice
                label="差异标记"
                value={String(value.diffMarkers ?? 'color')}
                options={DIFF_OPTIONS}
                onChange={(next) => void save({ diffMarkers: next })}
              />
            </SettingsRow>
          </SettingsGroup>

          <details className="appearance-advanced">
            <summary>更多显示偏好</summary>
            <SettingsGroup title="配色与字体">
              <SettingsRow title="主题" htmlFor="appearance-themePreset">
                <select
                  id="appearance-themePreset"
                  aria-label="主题"
                  value={activePreset}
                  onChange={(e) => savePerMode('themePreset', e.target.value)}
                >
                  <option value="default">M-Weft</option>
                  <option value="paper">纸张</option>
                </select>
              </SettingsRow>

              <SettingsRow title="强调色" htmlFor="appearance-accent">
                <select
                  id="appearance-accent"
                  aria-label="强调色"
                  value={activeAccent}
                  onChange={(e) => savePerMode('accent', e.target.value)}
                >
                  {ACCENT_OPTIONS.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </SettingsRow>

              <SettingsRow title="背景色">
                <div className="appearance-color">
                  <input
                    type="color"
                    aria-label="背景色选择"
                    tabIndex={-1}
                    value={/^#[0-9a-fA-F]{6}$/.test(activeBg) ? activeBg : '#ffffff'}
                    onChange={(e) => void save({ [`background${mode}`]: e.target.value.toLowerCase() })}
                  />
                  <input
                    type="text"
                    aria-label="背景色值"
                    maxLength={7}
                    pattern="#[0-9a-fA-F]{6}"
                    defaultValue={activeBg}
                    key={`bg-${activeBg}`}
                    onBlur={(e) => {
                      if (e.currentTarget.reportValidity()) {
                        void save({ [`background${mode}`]: e.currentTarget.value.toLowerCase() });
                      }
                    }}
                  />
                </div>
              </SettingsRow>

              <SettingsRow title="前景色">
                <div className="appearance-color">
                  <input
                    type="color"
                    aria-label="前景色选择"
                    tabIndex={-1}
                    value={/^#[0-9a-fA-F]{6}$/.test(activeFg) ? activeFg : '#171a21'}
                    onChange={(e) => void save({ [`foreground${mode}`]: e.target.value.toLowerCase() })}
                  />
                  <input
                    type="text"
                    aria-label="前景色值"
                    maxLength={7}
                    pattern="#[0-9a-fA-F]{6}"
                    defaultValue={activeFg}
                    key={`fg-${activeFg}`}
                    onBlur={(e) => {
                      if (e.currentTarget.reportValidity()) {
                        void save({ [`foreground${mode}`]: e.currentTarget.value.toLowerCase() });
                      }
                    }}
                  />
                </div>
              </SettingsRow>

              <SettingsRow title="字体" htmlFor="appearance-font">
                <select
                  id="appearance-font"
                  aria-label="字体"
                  value={activeFont}
                  onChange={(e) => savePerMode('font', e.target.value)}
                >
                  {FONT_OPTIONS.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </SettingsRow>
            </SettingsGroup>

            <SettingsGroup title="显示偏好">
              <SettingsRow
                title="分别设置浅色和深色"
                description="分别保留各自的强调色、背景、前景与字体。"
                htmlFor="appearance-separateModes"
              >
                <input
                  type="checkbox"
                  id="appearance-separateModes"
                  className="wm-switch settings-switch"
                  role="switch"
                  aria-label="分别设置浅色和深色"
                  checked={value.separateModes === true}
                  onChange={(e) => void save({ separateModes: e.target.checked })}
                />
              </SettingsRow>

              <SettingsRow title="对比度" description="调整说明文字和分隔线的清晰度。">
                <div className="appearance-range">
                  <input
                    type="range"
                    min={0}
                    max={100}
                    aria-label="对比度"
                    value={contrastDraft}
                    onChange={(e) => {
                      const next = e.target.value;
                      setContrastDraft(next);
                      if (!contrastRafRef.current) {
                        contrastRafRef.current = requestAnimationFrame(() => {
                          contrastRafRef.current = 0;
                          previewContrastVars(next);
                        });
                      }
                      if (contrastTimerRef.current) clearTimeout(contrastTimerRef.current);
                      contrastTimerRef.current = setTimeout(() => {
                        void save({ contrast: next });
                      }, 220);
                    }}
                  />
                  <output>{contrastDraft}</output>
                </div>
              </SettingsRow>

              <SettingsRow
                title="半透明侧边栏"
                description="让侧边栏透出一层柔和的背景。"
                htmlFor="appearance-translucentSidebar"
              >
                <input
                  type="checkbox"
                  id="appearance-translucentSidebar"
                  className="wm-switch settings-switch"
                  role="switch"
                  aria-label="半透明侧边栏"
                  checked={value.translucentSidebar === true}
                  onChange={(e) => void save({ translucentSidebar: e.target.checked })}
                />
              </SettingsRow>

              <SettingsRow
                title="页面全宽显示"
                description="让对话内容使用可用的页面宽度。"
                htmlFor="appearance-fullWidth"
              >
                <input
                  type="checkbox"
                  id="appearance-fullWidth"
                  className="wm-switch settings-switch"
                  role="switch"
                  aria-label="页面全宽显示"
                  checked={value.fullWidth === true}
                  onChange={(e) => void save({ fullWidth: e.target.checked })}
                />
              </SettingsRow>
            </SettingsGroup>

            <div className="appearance-code-preview markdown-body" aria-label="代码字号预览">
              <p>
                正文与代码分别设置，行内代码 <code>theme.mode</code>。
              </p>
              <div className="render-code">
                <pre>
                  <code>{'const greeting = "你好，M-Weft";'}</code>
                </pre>
              </div>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
