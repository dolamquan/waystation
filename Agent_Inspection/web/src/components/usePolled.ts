import { useCallback, useEffect, useState } from 'react';

/** Loads now and then keeps polling. An older answer never replaces a newer one. `null` loads only once. */
export function usePolled<T>(load: () => Promise<T>, everyMs: number | null): { readonly data?: T; readonly error?: string; readonly refresh: () => void } {
  const [state, setState] = useState<{ readonly data?: T; readonly error?: string }>({});
  const [asked, setAsked] = useState(0);
  const refresh = useCallback(() => setAsked((count) => count + 1), []);
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const data = await load();
        if (!stopped) setState({ data });
      } catch (error) {
        if (!stopped) setState((current) => ({ ...current, error: (error as Error).message }));
      }
      if (!stopped && everyMs !== null) timer = window.setTimeout(() => void poll(), everyMs);
    };
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [load, everyMs, asked]);
  return { ...state, refresh };
}
