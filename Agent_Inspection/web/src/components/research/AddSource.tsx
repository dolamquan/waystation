import { useRef, useState, type FormEvent } from 'react';
import type { PaperResult, ResearchSource } from '../../../../shared/research.ts';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';
import { readBase64 } from '../../readBase64.ts';
import { messageOf, researchApi, type NewSourceInput } from './researchApi.ts';
import { GoogleSource } from './GoogleSource.tsx';
import { VaultSource } from './VaultSource.tsx';

const MAX_FILE_BYTES = 40 * 1024 * 1024;
/** A lone link, arXiv id or DOI is added directly; anything else typed is a search. */
const DIRECT = /^(https?:\/\/\S+|(arxiv:\s*)?\d{4}\.\d{4,5}(v\d+)?|(doi:\s*)?10\.\d{4,9}\/\S+)$/i;

type Props = {
  readonly projectId: string;
  /** The project's vault, offered first. */
  readonly vaultId?: string;
  readonly sources: readonly ResearchSource[];
  readonly onAdded: (source: ResearchSource) => void;
  readonly onClose: () => void;
};

/** One box for links and arXiv searches, plus files and pasted text. */
export function AddSource({ projectId, vaultId, sources, onAdded, onClose }: Props) {
  const [query, setQuery] = useState('');
  const [papers, setPapers] = useState<readonly PaperResult[]>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  const [other, setOther] = useState<'text' | 'vault' | 'google'>();
  const pasting = other === 'text';
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  const add = async (input: NewSourceInput, key: string): Promise<boolean> => {
    setBusy(key); setError('');
    try { onAdded(await researchApi.addSource(projectId, input)); return true; }
    catch (cause) { setError(messageOf(cause)); return false; }
    finally { setBusy(undefined); }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const typed = query.trim();
    if (!typed || busy) return;
    if (DIRECT.test(typed)) { if (await add({ url: typed }, 'link')) onClose(); return; }
    setBusy('search'); setError(''); setOther(undefined);
    try { setPapers(await researchApi.papers(projectId, typed)); }
    catch (cause) { setError(messageOf(cause)); }
    finally { setBusy(undefined); }
  };
  const addFiles = async (files: readonly File[]) => {
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) { setError(`${file.name} is larger than 40 MB.`); return; }
      try { if (!await add({ file: { name: file.name, data: await readBase64(file) } }, 'file')) return; }
      catch (cause) { setError(messageOf(cause)); return; }
    }
    if (files.length) onClose();
  };
  const addText = async (event: FormEvent) => {
    event.preventDefault();
    if (await add({ title, text }, 'text')) onClose();
  };

  return <Modal title="Add a source" onClose={onClose} className="research-add">
    <div className="modal-body" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void addFiles([...event.dataTransfer.files]); }}>
      <form className="research-add-search" onSubmit={(event) => void submit(event)}>
        <input className="text-input" data-autofocus value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Link or search"
          placeholder="Paste a link, arXiv id or DOI, or search arXiv" />
        <button className="btn btn-go" disabled={!!busy || !query.trim()}>{busy === 'link' ? 'Adding…' : busy === 'search' ? 'Searching…' : DIRECT.test(query.trim()) ? 'Add' : 'Search'}</button>
      </form>
      <div className="research-add-other">
        <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => fileInput.current?.click()}><Icon name="folder" size={14} />{busy === 'file' ? 'Reading…' : 'Choose files'}</button>
        <button type="button" className="btn btn-small" aria-expanded={pasting} onClick={() => setOther(pasting ? undefined : 'text')}><Icon name="copy" size={14} />Paste text</button>
        <button type="button" className="btn btn-small" aria-expanded={other === 'vault'} onClick={() => setOther(other === 'vault' ? undefined : 'vault')}><Icon name="book" size={14} />From a vault</button>
        <button type="button" className="btn btn-small" aria-expanded={other === 'google'} onClick={() => setOther(other === 'google' ? undefined : 'google')}><Icon name="file" size={14} />Google Docs</button>
        <span>PDF, Markdown, HTML or text. You can also drop files here.</span>
        <input ref={fileInput} type="file" hidden multiple accept=".pdf,.md,.txt,.html,.htm,.csv" onChange={(event) => { void addFiles([...event.target.files ?? []]); event.target.value = ''; }} />
      </div>
      {error && <p className="research-error" role="alert">{error}</p>}
      {pasting && <form className="research-add-text" onSubmit={(event) => void addText(event)}>
        <input className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} aria-label="Title" placeholder="Title" maxLength={300} required />
        <textarea className="text-input" rows={7} value={text} onChange={(event) => setText(event.target.value)} aria-label="Text" placeholder="Paste the text" required />
        <button className="btn btn-go" disabled={!!busy}>{busy === 'text' ? 'Adding…' : 'Add text'}</button>
      </form>}
      {other === 'vault' && <VaultSource vaultId={vaultId} sources={sources} busy={busy} onAdd={(input, key) => void add(input, key)} />}
      {other === 'google' && <GoogleSource sources={sources} busy={busy} onAdd={(input, key) => void add(input, key)} />}
      {papers && !other && <ul className="research-papers" aria-label="arXiv results">
        {papers.length === 0 && <li>No papers matched. Try fewer words, or ask the agent to find sources.</li>}
        {papers.map((paper) => {
          const added = sources.some((source) => source.url === paper.url);
          return <li key={paper.url}>
            <div><strong>{paper.title}</strong><small>{paper.authors} · {paper.year}</small>
              <details><summary>Abstract</summary><p>{paper.abstract}</p></details></div>
            <button className="btn btn-small" disabled={added || !!busy} onClick={() => void add({ url: paper.url }, paper.url)}>{added ? 'Added' : busy === paper.url ? 'Adding…' : 'Add'}</button>
          </li>;
        })}
      </ul>}
    </div>
  </Modal>;
}
