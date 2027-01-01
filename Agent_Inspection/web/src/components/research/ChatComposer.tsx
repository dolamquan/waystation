import { useEffect, useRef, useState } from 'react';
import { RESEARCH_TASKS, RESEARCH_VENDORS, scopeOf, type ResearchScope, type ResearchSnapshot } from '../../../../shared/research.ts';
import { IMAGE_ACCEPT, MAX_IMAGES, useImageAttachments } from '../../composer/useImageAttachments.ts';
import { readBase64 } from '../../readBase64.ts';
import { useProviders } from '../../useProviders.ts';
import { Icon } from '../Icon.tsx';
import { ModelPicker } from '../ModelPicker.tsx';
import { messageOf, researchApi } from './researchApi.ts';

const MAX_MESSAGE_CHARS = 6000;
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const FILES = '.pdf,.md,.txt,.html,.htm,.csv';
const SCOPES: readonly { readonly id: ResearchScope; readonly label: string; readonly hint: string }[] = [
  { id: 'sources', label: 'My sources', hint: 'Answers rest on the sources in this project. The agent cannot use the web.' },
  { id: 'web', label: 'Sources + web', hint: 'The agent also searches the web, and cites the pages it read.' },
];

/** A passage to ask about. A new object each time, so the same words can be sent twice. */
export interface Passage { readonly text: string }

type Props = {
  readonly snapshot: ResearchSnapshot;
  readonly passage?: Passage;
  readonly selected: ReadonlySet<string>;
  readonly noteId?: string;
  readonly error: string;
  readonly onError: (message: string) => void;
  readonly onChanged: () => Promise<void>;
  /** A file dropped on the message is a source now, and the question is about it. */
  readonly onSourceAdded: (id: string) => void;
  readonly onStop: () => void;
};

/** Where a question is written: what it may use, what goes with it, and the ready-made tasks. */
export function ChatComposer({ snapshot, passage, selected, noteId, error, onError, onChanged, onSourceAdded, onStop }: Props) {
  const { project, agent } = snapshot;
  const { providers } = useProviders();
  const attachments = useImageAttachments();
  const [vendor, setVendor] = useState(project.vendor ?? 'claude');
  /** The model to switch to, empty for no change. */
  const [model, setModel] = useState('');
  const [chosenScope, setChosenScope] = useState<ResearchScope>();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [reading, setReading] = useState('');
  /** Counts sent messages: each one starts the model picker afresh. */
  const [sent, setSent] = useState(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const latestText = useRef(text);
  useEffect(() => { latestText.current = text; }, [text]);
  const scope = chosenScope ?? scopeOf(project);
  const busy = agent?.status === 'busy' || agent?.status === 'waiting';
  const sourceIds = project.sources.map((source) => source.id).filter((id) => selected.has(id));
  const choices = providers.filter((provider) => RESEARCH_VENDORS.includes(provider.id));
  const isEmpty = !text.trim() && !attachments.images.length;

  useEffect(() => {
    if (!passage) return;
    const draft = latestText.current.trimEnd();
    const next = `${draft ? `${draft}\n\n` : ''}${passage.text}`;
    if (next.length > MAX_MESSAGE_CHARS) { onError('That passage does not fit in the message. Shorten the message, or select less.'); return; }
    onError(''); setText(next);
    box.current?.focus();
    // After the text is in the box: the end, where the question goes, comes into view.
    requestAnimationFrame(() => box.current?.scrollTo({ top: box.current.scrollHeight }));
  }, [passage, onError]);

  const ask = async (task?: string) => {
    if (sending || busy || reading || (!task && isEmpty)) return;
    setSending(true); onError('');
    try {
      await researchApi.ask(project.id, { task, text: text.trim() || undefined, sourceIds, noteId, vendor, scope, model: model || undefined,
        ...(attachments.images.length ? { images: attachments.images.map(({ data }) => ({ data })) } : {}) });
      setText(''); setModel(''); setSent((count) => count + 1); attachments.clear();
      await onChanged();
    } catch (cause) { onError(messageOf(cause)); }
    finally { setSending(false); }
  };
  /** Pictures go with the question. Anything else is something to cite, so it becomes a source. */
  const addFiles = async (files: readonly File[]) => {
    const pictures = files.filter((file) => file.type.startsWith('image/'));
    if (pictures.length) void attachments.add(pictures);
    for (const file of files.filter((item) => !pictures.includes(item))) {
      if (file.size > MAX_FILE_BYTES) { onError(`${file.name} is larger than 40 MB.`); continue; }
      setReading(file.name); onError('');
      try { onSourceAdded((await researchApi.addSource(project.id, { file: { name: file.name, data: await readBase64(file) } })).id); await onChanged(); }
      catch (cause) { onError(messageOf(cause)); }
      finally { setReading(''); }
    }
  };
  const lackOf = (task: (typeof RESEARCH_TASKS)[number]): string | undefined => {
    if (sourceIds.length < task.minSources) return `Tick ${task.minSources === 1 ? 'a source' : `${task.minSources} sources`} first`;
    return task.id === 'review' && !project.sources.length ? 'Add sources first' : undefined;
  };

  return <>
    <div className="research-tasks" role="group" aria-label="Research tasks">
      {RESEARCH_TASKS.map((task) => <button key={task.id} disabled={busy || sending || !!lackOf(task)} title={lackOf(task) ?? task.hint} onClick={() => void ask(task.id)}>{task.label}</button>)}
    </div>
    <form onSubmit={(event) => { event.preventDefault(); void ask(); }} onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => { if (!event.dataTransfer.files.length) return; event.preventDefault(); void addFiles([...event.dataTransfer.files]); }}>
      {(error || attachments.error) && <p className="research-error" role="alert">{error || attachments.error}</p>}
      <div className="research-scopes" role="radiogroup" aria-label="Answer from">
        {SCOPES.map((item) => <label key={item.id} title={item.hint}><input type="radio" name="research-scope" value={item.id} checked={scope === item.id} onChange={() => setChosenScope(item.id)} />
          {item.id === 'web' && <Icon name="globe" size={13} />}{item.label}</label>)}
      </div>
      {scope === 'sources' && !project.sources.length && <p className="research-scope">This project has no sources yet. Add one, or choose Sources + web.</p>}
      {sourceIds.length > 0 && <p className="research-scope">About {sourceIds.join(', ')}</p>}
      {reading && <p className="research-scope" role="status">Reading {reading}…</p>}
      {attachments.images.length > 0 && <ul className="research-attached" aria-label="Pictures to send">
        {attachments.images.map((image) => <li key={image.id}><img src={`data:image/*;base64,${image.data}`} alt={image.name} />
          <button type="button" className="icon-btn" disabled={sending} onClick={() => attachments.remove(image.id)} aria-label={`Remove ${image.name}`}><Icon name="close" size={12} /></button></li>)}
      </ul>}
      <textarea ref={box} className="text-input" rows={3} value={text} maxLength={MAX_MESSAGE_CHARS} aria-label="Message the research agent" placeholder={scope === 'web' ? 'Ask anything…' : 'Ask about your sources…'}
        onChange={(event) => setText(event.target.value)}
        onPaste={(event) => { const files = [...event.clipboardData.files]; if (files.length) { event.preventDefault(); void addFiles(files); } }}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void ask(); } }} />
      <div className="research-send">
        <input ref={picker} type="file" hidden multiple accept={`${IMAGE_ACCEPT},${FILES}`} onChange={(event) => { void addFiles([...event.target.files ?? []]); event.target.value = ''; }} />
        <button type="button" className="icon-btn" disabled={sending || !!reading || attachments.images.length >= MAX_IMAGES} onClick={() => picker.current?.click()} aria-label="Attach a picture or file" title="Attach a picture, or add a file as a source"><Icon name="plus" size={15} /></button>
        {!agent && <select className="text-input" aria-label="Agent" value={vendor} onChange={(event) => { setVendor(event.target.value); setModel(''); }}>
          {choices.map((provider) => <option key={provider.id} value={provider.id} disabled={provider.available === false}>{provider.label}{provider.available === false ? ' (unavailable)' : ''}</option>)}
        </select>}
        <ModelPicker key={`${agent?.vendor ?? vendor}-${sent}`} vendor={agent?.vendor ?? vendor} value={model} onChange={setModel} emptyLabel={agent ? `Current model${agent.model ? ` (${agent.model})` : ''}` : undefined} />
        {busy ? <button type="button" className="btn" onClick={onStop}>Stop</button>
          : <button className="btn btn-go" disabled={sending || !!reading || isEmpty}>{sending ? 'Sending…' : 'Ask'}</button>}
      </div>
    </form>
  </>;
}
