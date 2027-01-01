/** A coalesced call: `push` the newest value; `cancel` drops anything still waiting. */
export interface Coalesced<T> {
  readonly push: (value: T) => void;
  readonly cancel: () => void;
}

/**
 * Leading + trailing throttle that keeps only the newest value. The first push runs at once; pushes inside the
 * next `windowMs` collapse into one trailing call with the latest value. A burst of N updates costs at most two
 * calls per window instead of N.
 */
export function coalesceLatest<T>(run: (value: T) => void, windowMs: number): Coalesced<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: { readonly value: T } | undefined;

  const open = (): void => {
    timer = setTimeout(() => {
      timer = undefined;
      if (!waiting) return;
      const { value } = waiting;
      waiting = undefined;
      run(value);
      open();
    }, windowMs);
    timer.unref?.();
  };

  return {
    push: (value) => {
      if (timer) {
        waiting = { value };
        return;
      }
      run(value);
      open();
    },
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      waiting = undefined;
    },
  };
}
