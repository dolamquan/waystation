import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import type { ConsoleLimitView } from '../../../daemon/pty/consoleLimit.ts';

type Notify = (text: string, kind?: 'ok' | 'error') => void;

interface ConsoleLimitPanelProps {
  readonly notify: Notify;
}

/** Usage & schedules → how many consoles may run at once. Each is a live CLI process with its own MCP servers. */
export function ConsoleLimitPanel({ notify }: ConsoleLimitPanelProps) {
  const [view, setView] = useState<ConsoleLimitView>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    api.consoleLimit()
      .then((loaded) => { if (live) { setView(loaded); setDraft(String(loaded.limit)); } })
      .catch((err: unknown) => { if (live) setError((err as Error).message); });
    return () => { live = false; };
  }, []);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const saved = await api.saveConsoleLimit(Number(draft.trim()));
      setView(saved);
      setDraft(String(saved.limit));
      notify(saved.source === 'env' ? 'Saved, but the AGENT_TOWER_MAX_CONSOLES variable still sets the limit.' : 'Console limit saved');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const fromEnv = view?.source === 'env';
  return (
    <section className="ops-section workspace-panel spend-cap" aria-labelledby="console-limit-title">
      <div className="spend-cap-head">
        <h2 id="console-limit-title">Running consoles</h2>
        <p>How many Claude Code, Codex and shell consoles can run at once. Each one is a live process with its own MCP servers, so a higher limit uses more memory. The change applies to the next launch.</p>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {view && (
        <form className="spend-cap-form" onSubmit={(event) => void save(event)}>
          <label className="field">
            <span>At most, at once ({view.min}–{view.max}; default {view.defaultLimit})</span>
            <input className="text-input" type="number" inputMode="numeric" min={view.min} max={view.max} step={1}
              value={draft} onChange={(event) => setDraft(event.target.value)} disabled={fromEnv} />
          </label>
          {fromEnv && <p className="tile-note">Set by the AGENT_TOWER_MAX_CONSOLES environment variable. Remove it to change the limit here.</p>}
          <div className="spend-cap-actions">
            <button className="btn btn-go" type="submit" disabled={saving || fromEnv || draft.trim() === String(view.limit)}>{saving ? 'Saving…' : 'Save limit'}</button>
          </div>
        </form>
      )}
    </section>
  );
}
