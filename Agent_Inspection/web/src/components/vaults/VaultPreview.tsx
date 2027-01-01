import { useEffect, useState } from 'react';
import { splitPages } from '../../../../shared/research.ts';
import { parseResearchText } from '../../../../shared/researchNote.ts';
import { Modal } from '../Modal.tsx';
import { RichTextView } from '../richText/RichTextView.tsx';
import { messageOf, openedMessage, vaultsApi, type VaultDocument } from './vaultsApi.ts';
import './vaults.css';

type Props = {
  readonly vaultId: string;
  /** A path in the vault, or just a name, as `[[links]]` have. */
  readonly file: string;
  readonly page?: number;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  readonly onClose: () => void;
  /** Offers the file as a research source. Rejects with the reason when it cannot be added. */
  readonly onAddSource?: (path: string) => Promise<void>;
};

/** One note or paper from a vault, to read without leaving the page. */
export function VaultPreview({ vaultId, file, page, notify, onClose, onAddSource }: Props) {
  const [document, setDocument] = useState<VaultDocument>();
  const [error, setError] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  useEffect(() => {
    let active = true;
    vaultsApi.read(vaultId, file, page).then((next) => { if (active) setDocument(next); }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [vaultId, file, page]);
  const open = async () => {
    try { const message = openedMessage((await vaultsApi.open(vaultId, document?.path)).added, 'the folder that just opened'); if (message) notify(message); }
    catch (cause) { setError(messageOf(cause)); }
  };
  const add = async () => {
    if (!onAddSource || !document) return;
    setIsAdding(true); setError('');
    try { await onAddSource(document.path); onClose(); } catch (cause) { setError(messageOf(cause)); setIsAdding(false); }
  };
  return <Modal title={document?.title ?? file} className="vault-preview" onClose={onClose}>
    <div className="modal-body">
      {error && <p className="vault-error" role="alert">{error}</p>}
      {!document && !error && <p role="status">Opening…</p>}
      {document && <p className="vault-path">{document.path}{page ? ` · page ${page}` : ''}</p>}
      {document?.kind === 'note' && <RichTextView text={document.text} parse={parseResearchText} />}
      {document?.kind === 'pdf' && splitPages(document.text).map((part, index) => <section key={part.page ?? `part-${index}`}>{part.page && <h3>Page {part.page}</h3>}<p>{part.text}</p></section>)}
    </div>
    <footer className="modal-foot">
      <button className="btn" disabled={!document} onClick={() => void open()}>Open in Obsidian</button>
      {onAddSource && <button className="btn btn-go" disabled={!document || isAdding} onClick={() => void add()}>{isAdding ? 'Adding…' : 'Add as source'}</button>}
    </footer>
  </Modal>;
}
