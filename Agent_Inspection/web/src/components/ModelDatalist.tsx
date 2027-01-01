import type { Vendor } from '../models.ts';
import { useModelOptions } from '../useModelOptions.ts';

/** Model names offered while typing in an input whose `list` is `id`. */
export function ModelDatalist({ id, vendor }: { readonly id: string; readonly vendor: Vendor }) {
  return <datalist id={id}>{useModelOptions(vendor).map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}</datalist>;
}
