import { useState } from 'react';
import { tableAlignment, tableCells, writeTable } from '../../../../shared/researchText.ts';
import { Icon } from '../Icon.tsx';

type Props = { readonly source: string; readonly onChange: (source: string) => void };

/** A table's cells as boxes to type in. Holds the text itself, so a space at the end of a cell is not lost while typing. */
export function TableGrid({ source, onChange }: Props) {
  const [rows, setRows] = useState<readonly (readonly string[])[]>(() => tableCells(source));
  /** What this grid last wrote. Any other text came from elsewhere, such as undo. */
  const [written, setWritten] = useState(source);
  if (source !== written) { setWritten(source); setRows(tableCells(source)); }
  const align = tableAlignment(source);
  const columns = rows[0]!.length;
  const change = (next: readonly (readonly string[])[]) => { const text = writeTable(next, align); setRows(next); setWritten(text); onChange(text); };
  const setCell = (row: number, column: number, value: string) => change(rows.map((cells, y) => (y === row ? cells.map((cell, x) => (x === column ? value : cell)) : cells)));
  return <div className="research-grid">
    <div className="research-table"><table><tbody>{rows.map((cells, y) => <tr key={y}>
      {cells.map((cell, x) => { const Cell = y ? 'td' : 'th'; return <Cell key={x}><input value={cell} autoFocus={!y && !x} aria-label={y ? `Row ${y}, ${cells.length > 1 ? rows[0]![x] || `column ${x + 1}` : 'cell'}` : `Heading of column ${x + 1}`}
        onChange={(event) => setCell(y, x, event.target.value)} /></Cell>; })}
      <td className="research-grid-tool">{y > 0 && rows.length > 2 && <button type="button" className="icon-btn" aria-label={`Remove row ${y}`} title="Remove row" onClick={() => change(rows.filter((_, at) => at !== y))}><Icon name="close" size={12} /></button>}</td>
    </tr>)}</tbody></table></div>
    <div className="research-grid-tools">
      <button type="button" className="btn btn-small" onClick={() => change([...rows, Array.from({ length: columns }, () => '')])}><Icon name="plus" size={13} />Row</button>
      <button type="button" className="btn btn-small" onClick={() => change(rows.map((cells) => [...cells, '']))}><Icon name="plus" size={13} />Column</button>
      {columns > 1 && <button type="button" className="btn btn-small" onClick={() => change(rows.map((cells) => cells.slice(0, -1)))}>Remove last column</button>}
    </div>
  </div>;
}
