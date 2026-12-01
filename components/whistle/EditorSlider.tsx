import type { CSSProperties } from "react";

export function EditorSlider({ label, value, valueText, min = 0, max, step = 1, disabled, onChange }: {
  label: string; value: number; valueText?: string; min?: number; max: number; step?: number; disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const percent = (value - min) / (max - min) * 100;
  return <input type="range" className="editor-slider" aria-label={label} aria-valuetext={valueText} value={value}
    min={min} max={max} step={step} disabled={disabled}
    style={{ "--range-progress": `${percent}%` } as CSSProperties}
    onChange={e => onChange(e.currentTarget.valueAsNumber)} />;
}
