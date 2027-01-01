import type { ConnectorAccount } from '../../shared/connectors.ts';
import type { GoogleDocResult, GoogleState } from '../../shared/research.ts';
import type { ConnectorBroker } from '../connectors/broker.ts';
import { LibraryInputError } from '../library/types.ts';
import { plainText, type ExtractedText } from './extract.ts';
import { download, DownloadRefused, type Fetcher } from './fetchSource.ts';

/**
 * Google Docs as sources, and notes as Google Docs. A document anyone with the link can open needs no account. For the
 * rest the operator signs in with Google; that sign-in is used for what the operator does and never handed to an agent.
 */

type Kind = 'document' | 'spreadsheets' | 'presentation';
export interface GoogleLink { readonly kind: Kind; readonly id: string; readonly url: string; /** The tab of a spreadsheet; the first one without it. */ readonly tab?: string }
export interface GoogleText { readonly extracted: ExtractedText; readonly title?: string }

const LINK = /^https:\/\/docs\.google\.com\/(?:a\/[^/]+\/)?(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([\w-]{20,120})(?:[/?#]|$)/;
const EXPORT: Readonly<Record<Kind, string>> = { document: 'export?format=txt', spreadsheets: 'export?format=csv', presentation: 'export/txt' };
const DOCUMENT_TYPE = 'application/vnd.google-apps.document';
const READ_TOOLS = ['drive_search', 'drive_metadata', 'drive_export'] as const;
const SAVE_TOOL = 'drive_save_doc';
/** Google exports at most 10 MB. */
const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
const SEARCH_LIMIT = 30;

const fail = (message: string): never => { throw new LibraryInputError(message); };

export function googleLink(raw: unknown): GoogleLink | undefined {
  const match = LINK.exec(typeof raw === 'string' ? raw.trim() : '');
  if (!match) return undefined;
  const kind = match[1] as Kind;
  const tab = kind === 'spreadsheets' ? /[?#&]gid=(\d{1,12})/.exec(raw as string)?.[1] : undefined;
  return { kind, id: match[2]!, url: `https://docs.google.com/${kind}/d/${match[2]}/edit${tab && tab !== '0' ? `#gid=${tab}` : ''}`, ...(tab ? { tab } : {}) };
}

/** The text of a document that anyone with the link can open; undefined when it is private. */
export async function publicGoogleText({ kind, id, tab }: GoogleLink, send?: Fetcher): Promise<GoogleText | undefined> {
  try {
    const file = await download(`https://docs.google.com/${kind}/d/${id}/${EXPORT[kind]}${tab ? `&gid=${tab}` : ''}`, send, MAX_EXPORT_BYTES);
    // A private document answers with the sign-in page.
    if (/html/i.test(file.contentType)) return undefined;
    return { extracted: plainText(Buffer.from(file.bytes).toString('utf8').replace(/^\uFEFF/, '')), title: file.fileName?.replace(/\.(txt|csv)$/i, '') };
  } catch (error) {
    if (error instanceof DownloadRefused && [401, 403, 404].includes(error.status)) return undefined;
    throw error;
  }
}

type Broker = Pick<ConnectorBroker, 'accountsFor' | 'connect' | 'disconnect' | 'removeAccount' | 'operatorInvoke'>;
/** Tells the sign-ins made here from those made under App access, which may serve other agents. */
const LABEL = 'Google Docs for Research';

export class GoogleDocs {
  constructor(private readonly broker: Broker | undefined, private readonly root: string, private readonly send?: Fetcher) {}

  private account(tool: string): ConnectorAccount | undefined {
    return this.broker?.accountsFor('drive').filter((account) => account.status === 'connected' && account.tools.includes(tool)).sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  state(redirectUri: string): GoogleState {
    const account = this.account('drive_export');
    return { redirectUri, canSave: !!this.account(SAVE_TOOL), ...(account ? { account: { id: account.id, label: account.label } } : {}) };
  }

  /** Starts a sign-in with the operator's own Google client. Returns the page to continue on. */
  connect(clientId: unknown, clientSecret: unknown, callback: string): { authorizationUrl: string } {
    if (!this.broker) return fail('Google accounts are not available here.');
    if (typeof clientSecret !== 'string' || !clientSecret.trim()) return fail('Enter the client secret Google shows next to the client ID.');
    // Sign-ins that were started and never finished.
    for (const account of this.own()) if (account.status === 'disconnected') this.broker.removeAccount(account.id);
    const { authorizationUrl } = this.broker.connect({ project: this.root, provider: 'drive', label: LABEL, tools: [...READ_TOOLS, SAVE_TOOL], clientId, clientSecret }, callback);
    return { authorizationUrl: authorizationUrl ?? fail('Google gave no sign-in page.') };
  }

  disconnect(): void {
    const connected = this.own().filter((account) => account.status === 'connected');
    if (!connected.length) fail('This Google account was connected under Architecture → App access. Disconnect it there.');
    for (const account of connected) { this.broker!.disconnect(account.id); this.broker!.removeAccount(account.id); }
  }

  private own(): ConnectorAccount[] { return (this.broker?.accountsFor('drive') ?? []).filter((account) => account.label === LABEL); }

  private async invoke(tool: string, input: Record<string, unknown>): Promise<unknown> {
    const account = this.account(tool) ?? fail('Connect Google first: Add a source → Google Docs.');
    return this.broker!.operatorInvoke(account.id, tool, input, MAX_EXPORT_BYTES);
  }

  async search(raw: unknown): Promise<GoogleDocResult[]> {
    const words = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    const quoted = words.replace(/[\\']/g, '\\$&');
    const query = [`mimeType = '${DOCUMENT_TYPE}'`, 'trashed = false', ...(words ? [`(name contains '${quoted}' or fullText contains '${quoted}')`] : [])].join(' and ');
    const { files } = await this.invoke('drive_search', { query, limit: SEARCH_LIMIT }) as { files?: { id?: unknown; name?: unknown; modifiedTime?: unknown }[] };
    return (files ?? []).flatMap((file) => (typeof file.id === 'string' && typeof file.name === 'string'
      ? [{ title: file.name, modifiedAt: Date.parse(String(file.modifiedTime)) || 0, url: `https://docs.google.com/document/d/${file.id}/edit` }] : []));
  }

  /** A document's text: with the operator's account when there is one, and as anyone could read it otherwise. */
  async read(link: GoogleLink): Promise<GoogleText> {
    let refusal: Error | undefined;
    if (link.kind !== 'spreadsheets' && this.account('drive_export')) {
      try {
        const [{ text }, { name }] = await Promise.all([this.invoke('drive_export', { fileId: link.id }), this.invoke('drive_metadata', { fileId: link.id })]) as [{ text: string }, { name?: string }];
        return { extracted: plainText(text.replace(/^\uFEFF/, '')), title: name };
      } catch (error) { refusal = error as Error; }
    }
    const open = await publicGoogleText(link, this.send);
    if (open) return open;
    if (refusal) return fail(`Google did not give this document: ${refusal.message} If the sign-in is old, connect Google again under Add a source → Google Docs.`);
    return fail(link.kind === 'spreadsheets' ? 'That spreadsheet is private. Share it with "Anyone with the link", or download it as CSV and add the file.'
      : 'That document is private. Connect Google under Add a source → Google Docs, or share it with "Anyone with the link".');
  }

  /** Makes a Google Doc from Markdown. */
  async save(title: string, markdown: string): Promise<{ url: string }> {
    const { id } = await this.invoke(SAVE_TOOL, { title, text: markdown }) as { id?: unknown };
    return { url: `https://docs.google.com/document/d/${typeof id === 'string' ? id : fail('Google did not say where the document is. Look for it in your Drive.')}/edit` };
  }
}
