import { useCallback, useEffect, useState } from 'react';
import { api, type FoundryBoard, type FoundryCard } from '../api.ts';
import { ComputersPanel } from './FoundryComputers.tsx';
import { FoundryStatus, NewIdea, NewTicket, agentName, type Act, type Adding } from './FoundryControls.tsx';
import { TicketDetail } from './FoundryDetail.tsx';
import { LessonsPanel } from './FoundryLessons.tsx';
import { RepoStates } from './FoundryMerge.tsx';
import { PhonePanel } from './FoundryPhone.tsx';
import { AddRepo } from './FoundryRepo.tsx';
import { Icon } from './Icon.tsx';
import { PanelEmpty } from './SectionTabs.tsx';
import { duration, eventText, isProblem, needsYou, stateText, when } from './foundryText.ts';
import { usePolled } from './usePolled.ts';

const POLL_RUNNING_MS = 3_000;
const POLL_IDLE_MS = 15_000;
/** Older finished work is in the table. */
const MAX_FINISHED = 6;
const COLUMNS: readonly { readonly title: string; readonly has: (card: FoundryCard) => boolean }[] = [
  { title: 'Needs you', has: needsYou },
  { title: 'Plan', has: (card) => card.status === 'refine' },
  { title: 'Build', has: (card) => card.status === 'build' },
  { title: 'Check and review', has: (card) => card.status === 'check' || card.status === 'review' || card.status === 'publish' || card.status === 'handover' || card.status === 'collect' },
  { title: 'Finished', has: (card) => !needsYou(card) && (card.status === 'done' || card.status === 'stopped') },
];

interface CardsProps { readonly board: FoundryBoard; readonly selectedId: number | undefined; readonly onSelect: (id: number) => void }

function Board({ board, selectedId, onSelect }: CardsProps) {
  return <div className="foundry-board">{COLUMNS.map(({ title, has }) => {
    const cards = board.tickets.filter(has);
    const shown = title === 'Finished' ? [...cards].reverse().slice(0, MAX_FINISHED) : cards;
    return <section key={title} className="foundry-column" aria-label={title}>
      <h2>{title}<span>{cards.length}</span></h2>
      {shown.map((card) => <button key={card.id} className={`foundry-card${card.active ? ' is-active' : needsYou(card) ? ' is-waiting' : ''}`} aria-pressed={card.id === selectedId} onClick={() => onSelect(card.id)}>
        <strong>{card.title}</strong>
        <small>#{card.id} · {card.kind === 'idea' ? 'Idea' : 'Ticket'} · {card.repo}</small>
        <span className="foundry-note">{stateText(card, board.running)}</span>
      </button>)}
    </section>;
  })}</div>;
}

interface TableProps { readonly cards: readonly FoundryCard[]; readonly running: boolean; readonly selectedId: number | undefined; readonly onSelect: (id: number) => void }

function WorkTable({ cards, running, selectedId, onSelect }: TableProps) {
  return <div className="foundry-scroll"><table className="foundry-table">
    <thead><tr><th>Work</th><th>Status</th><th>Agents</th><th>Queued</th><th>Started</th><th>Finished</th><th>Took</th><th>Problems</th></tr></thead>
    <tbody>{[...cards].reverse().map((card) => <tr key={card.id} aria-selected={card.id === selectedId}>
      <td><button className="foundry-link" onClick={() => onSelect(card.id)}>#{card.id} {card.title}</button></td>
      <td>{stateText(card, running)}</td>
      <td>{card.vendors.map(agentName).join(', ') || '—'}</td>
      <td>{when(card.queuedAt)}</td><td>{when(card.startedAt)}</td><td>{when(card.finishedAt)}</td>
      <td>{card.finishedAt && card.startedAt ? duration(card.finishedAt - card.startedAt) : '—'}</td>
      <td className={card.reason ? 'foundry-bad' : undefined}>{card.reason ? card.reason.split('\n')[0]!.slice(0, 140) : card.problems ? `${card.problems} earlier, recovered` : '—'}</td>
    </tr>)}</tbody>
  </table></div>;
}

function AllWork({ board, selectedId, onSelect, onArchive }: CardsProps & { readonly onArchive: () => void }) {
  return <section aria-labelledby="foundry-work">
    <div className="foundry-heading"><h2 id="foundry-work">All work</h2>
      {board.tickets.some((card) => card.settled) && <button className="btn" onClick={onArchive}>Archive all finished</button>}</div>
    {board.tickets.length ? <WorkTable cards={board.tickets} running={board.running} selectedId={selectedId} onSelect={onSelect} /> : <p>Nothing here. Finished work is in the archive.</p>}
  </section>;
}

/** Finished work that is off the dashboard. Loaded only when it is opened, or when a link leads to it. */
function Archive({ archive, hidden, open, onToggle, ...table }: Omit<TableProps, 'cards'> & {
  readonly archive: { readonly data?: readonly FoundryCard[]; readonly error?: string }; readonly hidden: number; readonly open: boolean; readonly onToggle: () => void;
}) {
  if (!hidden) return null;
  return <section aria-labelledby="foundry-archive">
    <div className="foundry-heading"><h2 id="foundry-archive">Archive</h2><button className="btn" aria-expanded={open} onClick={onToggle}>{open ? 'Hide archive' : `Show archive (${hidden})`}</button></div>
    {open && archive.error && <p role="alert">Couldn’t load the archive. {archive.error}</p>}
    {open && (archive.data ? <WorkTable cards={archive.data} {...table} /> : !archive.error && <p>Loading…</p>)}
  </section>;
}

function Recent({ board, onSelect }: Omit<CardsProps, 'selectedId'>) {
  if (!board.recent.length) return null;
  return <section aria-labelledby="foundry-recent">
    <h2 id="foundry-recent">Recent activity</h2>
    <div className="foundry-scroll"><table className="foundry-table"><tbody>{board.recent.map((entry, index) => <tr key={index}>
      <td>{when(entry.at)}</td>
      <td><button className="foundry-link" onClick={() => onSelect(entry.ticketId)}>#{entry.ticketId} {entry.title}</button></td>
      <td className={isProblem(entry.kind) ? 'foundry-bad' : undefined}>{eventText(entry)}</td>
    </tr>)}</tbody></table></div>
  </section>;
}

/** Every idea and ticket: where it is, what its agent is doing, and what came out. */
export function FoundryView({ notify }: { readonly notify: (text: string, kind?: 'ok' | 'error') => void }) {
  const [everyMs, setEveryMs] = useState(POLL_IDLE_MS);
  const [selectedId, setSelectedId] = useState<number>();
  const [adding, setAdding] = useState<Adding>();
  const [archiveOpen, setArchiveOpen] = useState(false);
  // A server started before an update does not send `usage`, `merging` or `hidden` yet.
  const load = useCallback(async () => {
    const { foundry } = await api.foundry();
    return { ...foundry, usage: foundry.usage ?? [], merging: foundry.merging ?? [], hidden: foundry.hidden ?? 0 };
  }, []);
  const { data: board, error, refresh } = usePolled(load, everyMs);
  const elsewhere = board !== undefined && selectedId !== undefined && !board.tickets.some((card) => card.id === selectedId);
  const wantsArchive = (archiveOpen || elsewhere) && (board?.hidden ?? 0) > 0;
  const loadArchive = useCallback(async () => (wantsArchive ? (await api.foundryArchive()).tickets : undefined), [wantsArchive]);
  const archive = usePolled(loadArchive, wantsArchive ? everyMs : null);
  const act: Act = async (work, done) => {
    try {
      await work();
      notify(done);
      return true;
    } catch (failure) {
      notify((failure as Error).message, 'error');
      return false;
    } finally {
      refresh();
      archive.refresh();
      // Starting and stopping take a moment, so watch closely until the next poll settles it.
      setEveryMs(POLL_RUNNING_MS);
    }
  };
  const live = board ? board.running || board.wanted : false;
  useEffect(() => { setEveryMs(live ? POLL_RUNNING_MS : POLL_IDLE_MS); }, [live]);

  if (!board) return error
    ? <div className="detail-load-error" role="alert"><p>Couldn’t load Foundry. {error}</p></div>
    : <div className="workspace-loading" role="status"><Icon name="clock" />Loading Foundry…</div>;
  const selected = [...board.tickets, ...(archive.data ?? [])].find((card) => card.id === selectedId);
  const toggle = (id: number) => setSelectedId((current) => (current === id ? undefined : id));
  const close = () => setAdding(undefined);
  // Starts with the choice: a helper needs no setup, and the center's setup steps are behind its own option.
  if (!board.configured) return <div className="foundry-view"><ComputersPanel board={board} act={act} onSelect={setSelectedId} /></div>;
  const archiveFinished = () => void act(() => api.archiveFinishedFoundry(), 'Finished work is in the archive. Nothing was deleted.');
  return <div className="foundry-view">
    <FoundryStatus board={board} act={act} onAdd={setAdding} />
    <RepoStates board={board} act={act} onSelect={setSelectedId} />
    {adding === 'idea' && <NewIdea repos={board.repos} act={act} onClose={close} />}
    {adding === 'ticket' && <NewTicket repos={board.repos} act={act} onClose={close} />}
    {adding === 'repo' && <AddRepo act={act} onClose={close} />}
    {adding === 'lessons' && <LessonsPanel repos={board.repos} act={act} onSelect={setSelectedId} onClose={close} />}
    {adding === 'computers' && <ComputersPanel board={board} act={act} onSelect={setSelectedId} onClose={close} />}
    {adding === 'phone' && <PhonePanel board={board} act={act} onClose={close} />}
    {error && <p role="alert">Couldn’t refresh. Showing the last known state. {error}</p>}
    {board.tickets.length === 0 && !board.hidden
      ? <PanelEmpty icon="layers" title="Nothing here yet"><p>{board.repos.length ? 'Choose New idea and describe what you want.' : 'Choose Add repo to say where agents should work.'}</p></PanelEmpty>
      : <>
        <Board board={board} selectedId={selectedId} onSelect={toggle} />
        {selected && <TicketDetail key={selected.id} card={selected} everyMs={everyMs} running={board.running} act={act} onSelect={setSelectedId} onClose={() => setSelectedId(undefined)} />}
        <AllWork board={board} selectedId={selectedId} onSelect={toggle} onArchive={archiveFinished} />
        <Archive archive={archive} hidden={board.hidden} open={archiveOpen} onToggle={() => setArchiveOpen((open) => !open)} running={board.running} selectedId={selectedId} onSelect={toggle} />
        <Recent board={board} onSelect={setSelectedId} />
      </>}
  </div>;
}
