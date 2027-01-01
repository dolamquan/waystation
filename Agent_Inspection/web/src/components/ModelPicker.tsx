import { useState } from 'react';
import { DEFAULT_MODEL_LABEL, MODEL_NAME_PATTERN, type Vendor } from '../models.ts';
import { useModelOptions } from '../useModelOptions.ts';

const CUSTOM = '__custom__';

interface ModelPickerProps {
  readonly vendor: Vendor;
  readonly value: string;
  readonly onChange: (model: string) => void;
  /** Label for the empty choice; defaults to the vendor's own default model. */
  readonly emptyLabel?: string;
}

/** Default, a known model, or "Custom…" to type any other name. Remount (key) on vendor change. */
export function ModelPicker({ vendor, value, onChange, emptyLabel }: ModelPickerProps) {
  const suggestions = useModelOptions(vendor);
  const [choseCustom, setChoseCustom] = useState(false);
  // Derived, because the live list arrives after the first render.
  const isCustom = choseCustom || (value !== '' && !suggestions.some((m) => m.id === value));

  const choose = (next: string) => {
    setChoseCustom(next === CUSTOM);
    onChange(next === CUSTOM ? '' : next);
  };

  return (
    <>
      <select className="text-input" aria-label="Model" value={isCustom ? CUSTOM : value} onChange={(e) => choose(e.target.value)}>
        <option value="">{emptyLabel ?? DEFAULT_MODEL_LABEL[vendor] ?? 'Default (agent configuration)'}</option>
        {suggestions.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        <option value={CUSTOM}>Custom…</option>
      </select>
      {isCustom && (
        <input
          className="text-input"
          aria-label="Custom model name"
          value={value}
          onChange={(e) => { setChoseCustom(true); onChange(e.target.value); }}
          pattern={MODEL_NAME_PATTERN}
          title="Letters, digits, dots, dashes, colons, slashes and @"
          placeholder="Model name"
          autoFocus={choseCustom}
          required
        />
      )}
    </>
  );
}
