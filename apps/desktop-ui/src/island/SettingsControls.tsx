import type { ReactNode } from 'react';

export function SettingsGroup({
  title,
  children,
}: {
  readonly title?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="wm-group settings-group">
      {title && <h2 className="wm-group-title settings-group-title">{title}</h2>}
      <div className="wm-card settings-group-card">{children}</div>
    </section>
  );
}

export function SettingsRow({
  title,
  description,
  htmlFor,
  className = '',
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly htmlFor?: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={`wm-row settings-row${className ? ` ${className}` : ''}`}>
      <div className="wm-row-copy">
        <label className="wm-row-title" htmlFor={htmlFor}>
          {title}
        </label>
        {description && <p className="wm-description muted">{description}</p>}
      </div>
      {children}
    </div>
  );
}

export function SegmentedChoice({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: ReadonlyArray<readonly [string, string]>;
  readonly onChange: (next: string) => void;
}) {
  return (
    <div className="appearance-choice">
      <div className="wm-segmented settings-segmented" role="group" aria-label={label}>
        {options.map(([optVal, optLabel]) => (
          <button
            key={optVal}
            type="button"
            className="wm-button wm-button--text"
            data-value={optVal}
            aria-pressed={value === optVal}
            onClick={() => {
              if (value !== optVal) onChange(optVal);
            }}
          >
            {optLabel}
          </button>
        ))}
      </div>
    </div>
  );
}
