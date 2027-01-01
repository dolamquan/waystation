import katex from 'katex';
import { useMemo } from 'react';

/** A LaTeX equation as MathML, which the browser draws itself, so no fonts or stylesheet are needed. */
export function Equation({ tex, display = false }: { readonly tex: string; readonly display?: boolean }) {
  const html = useMemo(() => {
    // Untrusted input: `trust` off refuses links and raw HTML, and the limits stop runaway macros and sizes.
    try { return katex.renderToString(tex, { output: 'mathml', displayMode: display, trust: false, maxExpand: 200, maxSize: 20 }); }
    catch { return undefined; }
  }, [tex, display]);
  if (html === undefined) return <code title="This equation could not be read">{tex}</code>;
  return <span className={display ? 'research-equation research-equation-display' : 'research-equation'} dangerouslySetInnerHTML={{ __html: html }} />;
}
