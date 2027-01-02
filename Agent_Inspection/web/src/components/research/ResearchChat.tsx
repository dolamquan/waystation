import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { citable, type ResearchSnapshot } from '../../../../shared/research.ts';
import { api } from '../../api.ts';
import { useProviders } from '../../useProviders.ts';
import { Icon } from '../Icon.tsx';
import { Confirm } from '../Modal.tsx';
import { ChatComposer, type Passage } from './ChatComposer.tsx';
import type { Citation } from './CitedText.tsx';
import { SentPicture } from './Picture.tsx';
import { DocContext, NO_EDITS, type DocContextValue } from './docContext.ts';
import { DocEditCard } from './DocEditCard.tsx';
import { ReplyExtras } from './ReplyExtras.tsx';
import { messageOf, researchApi } from './researchApi.ts';
import { ResearchText } from './ResearchText.tsx';

type Props = {
  readonly snapshot: ResearchSnapshot;
  readonly passage?: Passage;
  readonly selected: ReadonlySet<string>;
  readonly noteId?: string;
  readonly onCite: (citation: Citation) => void;
  readonly onLink: (target: string, page?: number) => void;
  readonly onOpenSource: (id: string) => void;
  readonly onOpenNote: (id: string) => void;
  readonly onSourceAdded: (id: string) => void;
  readonly onChanged: () => Promise<void>;
  readonly onOpenAgent: (id: string) => void;
};

/** The conversation with the project's coding agent. */
export function ResearchChat({ snapshot, passage, selected, noteId, onCite, onLink, onOpenSource, onOpenNote, onSourceAdded, onChanged, onOpenAgent }: Props) {
  const { project, messages, agent } = snapshot;
  const { providers } = useProviders();
  const [error, setError] = useState('');
  const [restarting, setRestarting] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const busy = agent?.status === 'busy' || agent?.status === 'waiting';
  const vendorLabel = providers.find((provider) => provider.id === agent?.vendor)?.label ?? agent?.vendor;
  // Its identity changes only with what can be cited, so replies are not drawn again on every refresh.
  const sources = useMemo(() => citable({ sources: project.sources, webPages: project.webPages }), [project.sources, project.webPages]);

  const [docVersion, setDocVersion] = useState(0);
  const docs = useMemo<DocContextValue>(() => ({ edits: project.docEdits ?? NO_EDITS, version: docVersion, onChanged: () => { setDocVersion((current) => current + 1); void onChanged(); } }), [project.docEdits, docVersion, onChanged]);
  const titleOf = (id: string) => project.sources.find((source) => source.id === id)?.title;

  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [messages.length, busy]);
  const run = useCallback((action: () => Promise<unknown>) => { setError(''); action().then(onChanged).catch((cause: unknown) => setError(messageOf(cause))); }, [onChanged]);

  return <section className="research-chat" aria-label="Research agent">
    <header>
      <h2>Research agent</h2>
      {agent && <span className="research-agent">{vendorLabel}{agent.model ? ` · ${agent.model}` : ''}</span>}
      {agent && <button className="icon-btn" onClick={() => onOpenAgent(agent.id)} aria-label="Open session details" title="Session details"><Icon name="expand" size={14} /></button>}
      {messages.length > 0 && <button className="icon-btn" onClick={() => setRestarting(true)} aria-label="New conversation" title="New conversation"><Icon name="refresh" size={14} /></button>}
    </header>
    <DocContext value={docs}><div className="research-log" ref={log} role="log" aria-label="Conversation">
      {messages.length === 0 && <div className="research-intro"><p>Your coding agent answers from your sources, or from your sources and the web. It cites the page behind each claim; click a citation to see the words it rests on.</p>
        <p>It can also write notes, show pictures and pages of a paper, and draw charts and diagrams. Paste a Google Docs link to open that document here and change it together. It uses the sign-in you already have, not an API key.</p>
        <p>It reads only this project{project.vaultId ? ' and its vault' : ''}, and uses the web only when you choose Sources + web or Find sources.</p></div>}
      {messages.map((message, index) => <div key={`${message.ts}-${index - messages.findIndex((item) => item.ts === message.ts)}`} className={`research-message research-message-${message.role}`}>
        {message.docEdit ? <DocEditCard projectId={project.id} id={message.docEdit} title={titleOf} /> : message.role === 'agent' ? <><ResearchText text={message.text} projectId={project.id} sources={sources} onCite={onCite} onLink={onLink} />
          <ReplyExtras text={message.text} snapshot={snapshot} onOpenSource={onOpenSource} onOpenNote={onOpenNote} onChanged={onChanged} onError={setError} /></>
          : <>{message.images && <div className="research-sent">{message.images.map((id) => <SentPicture key={id} projectId={project.id} id={id} />)}</div>}<p>{message.text}</p></>}
      </div>)}
      {agent?.error && <p className="research-error" role="alert">The last turn did not finish: {agent.error}</p>}
      {busy && <p className="research-working" role="status"><i aria-hidden="true" />{agent.status === 'waiting' ? 'Waiting for you in session details' : agent.activity || 'Working…'}</p>}
    </div></DocContext>
    <ChatComposer snapshot={snapshot} passage={passage} selected={selected} noteId={noteId} error={error} onError={setError} onChanged={onChanged} onSourceAdded={onSourceAdded}
      onStop={() => { if (agent) run(() => api.interrupt(agent.id)); }} />
    {restarting && <Confirm title="Start a new conversation?" body="This conversation is cleared and its agent stops. Sources and notes stay." confirmLabel="Start new" onConfirm={() => run(() => researchApi.newChat(project.id))} onClose={() => setRestarting(false)} />}
  </section>;
}
