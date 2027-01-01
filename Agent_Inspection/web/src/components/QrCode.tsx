import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

type Props = {
  readonly value: string;
  /** Rendered width and height in CSS pixels. */
  readonly size?: number;
  readonly label: string;
};

/** Quiet zone the QR standard asks for around the code, in modules. */
const QUIET_ZONE = 2;

/** The dark modules as one SVG path, so the code scales crisply and needs no innerHTML. */
function modulesPath(value: string): { readonly path: string; readonly extent: number } {
  const code = qrcode(0, 'M');
  code.addData(value);
  code.make();
  const count = code.getModuleCount();
  const runs: string[] = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (code.isDark(row, col)) runs.push(`M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`);
    }
  }
  return { path: runs.join(''), extent: count + QUIET_ZONE * 2 };
}

/** A scannable code for a phone camera. Always dark on light, which every scanner reads. */
export function QrCode({ value, size = 168, label }: Props) {
  const { path, extent } = useMemo(() => modulesPath(value), [value]);
  return (
    <svg className="qr-code" width={size} height={size} viewBox={`0 0 ${extent} ${extent}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={extent} height={extent} fill="#fff" />
      <path d={path} fill="#111" />
    </svg>
  );
}
