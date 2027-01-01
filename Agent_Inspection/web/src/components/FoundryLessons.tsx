import { useCallback, useState, type FormEvent } from 'react';
import { api, type FoundryBoard } from '../api.ts';
import { FormButtons, RepoPicker, useBusy, type Act } from './FoundryControls.tsx';
import { when } from './foundryText.ts';
import { usePolled } from './usePolled.ts';

const POLL_MS = 15_000;
const MAX_LENGTH = 300;

/** What agents learned from being corrected, and what the owner wants them to remember. */
export function LessonsPanel({ repos, act, onSelect, onClose }: { readonly repos: FoundryBoard['repos']; readonly act: Act; readonly onSelect: (id: number) => void; readonly onClose: () => void }) {
  const { busy, run } = useBusy(act);
  const load = useCallback(async () => (await api.foundryLessons()).lessons, []);
  const { data, error, refresh } = usePolled(load, POLL_MS);
  const [repo, setRepo] = useState(repos[0]?.name ?? '');
  const [text, setText] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.addFoundryLesson({ repo, text }), 'Agents will remember that')) { setText(''); refresh(); }
  };
  const forget = async (id: number) => { await run(() => api.forgetFoundryLesson(id), 'Forgotten'); refresh(); };
  return <section className="workspace-panel" aria-labelledby="foundry-lessons">
    <h2 id="foundry-lessons">Lessons</h2>
    <p>When a check, a reviewer or you correct an agent, it notes what to do differently next time. Later work in the same repo starts with these. Forget any that are wrong.</p>
    {error && <p role="alert">Couldn’t load the lessons. {error}</p>}
    {data && (data.length ? <ul className="foundry-lessons">{data.map((lesson) => <li key={lesson.id}>
      <span>{lesson.text}</span>
      <small>{lesson.repo} · {lesson.by === 'you' ? 'from you' : 'learned'}{lesson.ticketId !== null && <> in <button className="foundry-link" onClick={() => onSelect(lesson.ticketId!)}>#{lesson.ticketId}</button></>} · {when(lesson.at)}</small>
      <button className="btn" disabled={busy} onClick={() => void forget(lesson.id)} aria-label={`Forget: ${lesson.text}`}>Forget</button>
    </li>)}</ul> : <p>Nothing learned yet.</p>)}
    <form className="foundry-form" onSubmit={(event) => void submit(event)} aria-label="Add a lesson">
      <RepoPicker repos={repos} value={repo} onChange={setRepo} />
      <label>Something agents should always remember<input value={text} onChange={(event) => setText(event.target.value)} minLength={3} maxLength={MAX_LENGTH} placeholder="Use the existing date helpers instead of a new library" required /></label>
      <FormButtons label="Add lesson" disabled={busy || !text.trim()} onClose={onClose} />
    </form>
  </section>;
}
