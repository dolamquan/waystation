import { randomUUID } from 'node:crypto';
import { LibraryInputError } from '../library/types.ts';
import type { ConnectorProvider } from '../../shared/connectors.ts';
import { textToBlocks } from '../knowledge/notionBlocks.ts';

export const OAUTH = {
  gmail: { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' },
  drive: { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' },
  slack: { authorize: 'https://slack.com/oauth/v2/authorize', token: 'https://slack.com/api/oauth.v2.access' },
  canva: { authorize: 'https://www.canva.com/api/oauth/authorize', token: 'https://api.canva.com/rest/v1/oauth/token' },
} as const;
export type OAuthProvider = keyof typeof OAUTH;
export type ProviderRequest = { url: URL; method: 'GET' | 'POST' | 'PATCH'; body?: unknown; text?: boolean; /** A body that is not JSON. */ raw?: { type: string; body: string }; headers?: Record<string, string> };
const enc = (v: unknown) => encodeURIComponent(String(v));
/** Notion's API is versioned by header; this version keeps databases/{id}/query. */
export const NOTION_VERSION = '2022-06-28';
const NOTION = 'https://api.notion.com/v1';
const notionId = (v: unknown) => enc(String(v).replace(/-/g, ''));

function notionRequest(tool: string, a: Record<string, unknown>, n: unknown): ProviderRequest {
  const headers = { 'Notion-Version': NOTION_VERSION };
  const call = (method: ProviderRequest['method'], path: string, body?: unknown): ProviderRequest => ({ url: new URL(`${NOTION}${path}`), method, body, headers });
  switch (tool) {
    case 'notion_search': return call('POST', '/search', { query: a.query ?? '', page_size: n });
    case 'notion_page': return call('GET', `/pages/${notionId(a.pageId)}`);
    case 'notion_blocks': return call('GET', `/blocks/${notionId(a.pageId)}/children?page_size=100`);
    case 'notion_query_database': return call('POST', `/databases/${notionId(a.databaseId)}/query`, { page_size: n });
    case 'notion_append': return call('PATCH', `/blocks/${notionId(a.pageId)}/children`, { children: textToBlocks(String(a.text)) });
    case 'notion_create_page': return call('POST', '/pages', {
      parent: { page_id: String(a.parentPageId) },
      properties: { title: { title: [{ type: 'text', text: { content: String(a.title) } }] } },
      children: a.text ? textToBlocks(String(a.text)) : [],
    });
    case 'notion_mark_done': return call('PATCH', `/pages/${notionId(a.pageId)}`, {
      properties: { [String(a.property)]: a.kind === 'status' ? { status: { name: String(a.value ?? 'Done') } } : { checkbox: true } },
    });
    default: throw new LibraryInputError('Unsupported connector tool.');
  }
}
/** Drive turns the Markdown into a document because of the type asked for. */
function googleDocUpload(title: string, markdown: string): { type: string; body: string } {
  const boundary = `waystation-${randomUUID()}`;
  const part = (type: string, content: string): string => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\n\r\n${content}\r\n`;
  return { type: `multipart/related; boundary=${boundary}`, body: `${part('application/json', JSON.stringify({ name: title, mimeType: 'application/vnd.google-apps.document' }))}${part('text/markdown', markdown)}--${boundary}--` };
}
/** Fixed hosts, paths, verbs and body shapes: agents never supply an arbitrary URL or authorization header. */
export function providerRequest(provider: ConnectorProvider, tool: string, a: Record<string, unknown>): ProviderRequest {
  const get = (base: string, params: Record<string, unknown> = {}): ProviderRequest => { const url = new URL(base); for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v)); return { url, method: 'GET' }; };
  const post = (url: string, body: unknown): ProviderRequest => ({ url: new URL(url), method: 'POST', body });
  const n = a.limit ?? 20;
  if (provider === 'notion') return notionRequest(tool, a, n);
  switch (`${provider}:${tool}`) {
    case 'gmail:gmail_search': return get('https://gmail.googleapis.com/gmail/v1/users/me/messages', { q: a.query, maxResults: n });
    case 'gmail:gmail_read': return get(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${enc(a.messageId)}`, { format: 'full' });
    case 'gmail:gmail_send': {
      if (/[\r\n]/.test(String(a.to) + String(a.subject))) throw new LibraryInputError('Email recipient and subject must be single lines.');
      const subject = Buffer.from(String(a.subject)).toString('base64');
      const raw = Buffer.from(`To: ${a.to}\r\nSubject: =?UTF-8?B?${subject}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(String(a.body)).toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? ''}`).toString('base64url');
      return post('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { raw });
    }
    case 'drive:drive_search': return get('https://www.googleapis.com/drive/v3/files', { q: a.query ?? 'trashed = false', pageSize: n, fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)' });
    case 'drive:drive_metadata': return get(`https://www.googleapis.com/drive/v3/files/${enc(a.fileId)}`, { fields: 'id,name,mimeType,modifiedTime,webViewLink,description' });
    case 'drive:drive_export': return { ...get(`https://www.googleapis.com/drive/v3/files/${enc(a.fileId)}/export`, { mimeType: 'text/plain' }), text: true };
    case 'drive:drive_save_doc': return { ...post('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', undefined), raw: googleDocUpload(String(a.title), String(a.text)) };
    case 'drive:drive_doc_read': return get(`https://docs.googleapis.com/v1/documents/${enc(a.documentId)}`);
    case 'drive:drive_doc_edit': return post(`https://docs.googleapis.com/v1/documents/${enc(a.documentId)}:batchUpdate`, { requests: a.requests, writeControl: { requiredRevisionId: a.revisionId } });
    case 'slack:slack_channels': return get('https://slack.com/api/conversations.list', { types: 'public_channel', exclude_archived: true, limit: n });
    case 'slack:slack_history': return get('https://slack.com/api/conversations.history', { channel: a.channel, limit: n });
    case 'slack:slack_send': return post('https://slack.com/api/chat.postMessage', { channel: a.channel, text: a.text, unfurl_links: false, unfurl_media: false });
    case 'discord:discord_history': return get(`https://discord.com/api/v10/channels/${enc(a.channel)}/messages`, { limit: n });
    case 'discord:discord_send': return post(`https://discord.com/api/v10/channels/${enc(a.channel)}/messages`, { content: a.text, allowed_mentions: { parse: [] } });
    case 'whatsapp:whatsapp_template': return post(`https://graph.facebook.com/v25.0/${enc(a.phoneNumberId)}/messages`, { messaging_product: 'whatsapp', to: a.to, type: 'template', template: { name: a.template, language: { code: a.language } } });
    case 'canva:canva_designs': return get('https://api.canva.com/rest/v1/designs', { query: a.query });
    case 'canva:canva_design': return get(`https://api.canva.com/rest/v1/designs/${enc(a.designId)}`);
    case 'canva:canva_create': return post('https://api.canva.com/rest/v1/designs', { design_type: { type: 'preset', name: 'doc' }, title: a.title });
    default: throw new LibraryInputError('Unsupported connector tool.');
  }
}

export async function boundedText(response: Response, max = 80_000): Promise<string> {
  const reader = response.body?.getReader(); if (!reader) return '';
  let size = 0; const chunks: Uint8Array[] = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > max) throw new LibraryInputError('Provider response is too large; narrow the request.'); chunks.push(value); } }
  finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString('utf8');
}
