/** Public connector metadata. Provider tokens never belong in these objects or workflow graphs. */
export type ConnectorProvider = 'gmail' | 'drive' | 'slack' | 'discord' | 'whatsapp' | 'canva' | 'notion';
export interface ConnectorTool {
  name: string; label: string; description: string; write: boolean; scopes: string[];
  inputSchema: Record<string, unknown>;
  /** Only for what the operator does in Waystation: an approval of it would not show what it changes. Never granted to an agent. */
  operatorOnly?: boolean;
}
export interface ConnectorDefinition {
  id: ConnectorProvider; name: string; description: string; auth: 'oauth' | 'token'; docs: string;
  setup: string; tools: ConnectorTool[];
}
export interface ConnectorAccount {
  id: string; project: string; provider: ConnectorProvider; label: string; tools: string[];
  status: 'connected' | 'disconnected'; createdAt: number; expiresAt?: number;
}
export interface ConnectorGrant {
  id: string; accountId: string; project: string; architectureId: string; nodeId: string; agentName: string;
  tools: string[]; requireApproval: boolean; createdAt: number; expiresAt: number; revokedAt?: number;
}
export interface ConnectorApproval {
  id: string; grantId: string; project: string; agentName: string; tool: string; input: Record<string, unknown>;
  status: 'pending' | 'executing' | 'succeeded' | 'denied' | 'failed'; createdAt: number; expiresAt: number;
}
export interface ConnectorState { providers: ConnectorDefinition[]; accounts: ConnectorAccount[]; grants: ConnectorGrant[]; approvals: ConnectorApproval[] }
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string', minLength: 1, maxLength: 2000 };
const content = { type: 'string', minLength: 1, maxLength: 12000 };
const limit = { type: 'integer', minimum: 1, maximum: 50 };
const notionId = { type: 'string', pattern: '^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$' };
const tool = (name: string, label: string, write: boolean, scopes: string[], inputSchema: Record<string, unknown>, description = label): ConnectorTool => ({ name, label, description, write, scopes, inputSchema });
const gmailRead = ['https://www.googleapis.com/auth/gmail.readonly'];
const driveRead = ['https://www.googleapis.com/auth/drive.readonly'];
/** Only what changes words and paragraphs; Google checks the details. */
const docRequest = { type: 'object', minProperties: 1, maxProperties: 1, additionalProperties: false, properties: Object.fromEntries(['insertText', 'deleteContentRange', 'updateParagraphStyle', 'createParagraphBullets', 'deleteParagraphBullets'].map((name) => [name, { type: 'object' }])) };
export const CONNECTOR_PROVIDERS: ConnectorDefinition[] = [
  { id: 'gmail', name: 'Gmail', description: 'Find and read email; send with a separate permission.', auth: 'oauth', docs: 'https://developers.google.com/identity/protocols/oauth2/native-app', setup: 'Create a Google Desktop OAuth client, enable Gmail API, and add your account as a test user when the consent screen is in testing. Gmail scopes may require Google verification for distribution.', tools: [
    tool('gmail_search', 'Search email', false, gmailRead, schema({ query: str, limit }, ['query'])),
    tool('gmail_read', 'Read an email', false, gmailRead, schema({ messageId: str }, ['messageId'])),
    tool('gmail_send', 'Send an email', true, ['https://www.googleapis.com/auth/gmail.send'], schema({ to: str, subject: str, body: content }, ['to', 'subject', 'body'])),
  ] },
  { id: 'drive', name: 'Google Drive', description: 'Find files, read their metadata, export Google documents, and create new ones with a separate permission.', auth: 'oauth', docs: 'https://developers.google.com/drive/api/guides/about-auth', setup: 'Create a Google Desktop OAuth client and enable Drive API. Read-only Drive access may require verification for distribution.', tools: [
    tool('drive_search', 'Find files', false, driveRead, schema({ query: str, limit })),
    tool('drive_metadata', 'Read file metadata', false, driveRead, schema({ fileId: str }, ['fileId'])),
    tool('drive_export', 'Export document as text', false, driveRead, schema({ fileId: str }, ['fileId']), 'Export a Google document as plain text. Binary files and spreadsheets need a different export adapter.'),
    tool('drive_save_doc', 'Create a Google Doc', true, ['https://www.googleapis.com/auth/drive.file'], schema({ title: { ...str, maxLength: 200 }, text: { type: 'string', minLength: 1, maxLength: 400000 } }, ['title', 'text']), 'Create a Google Doc from Markdown. It cannot change documents made elsewhere.'),
    { ...tool('drive_doc_read', 'Read a Google Doc with its layout', false, driveRead, schema({ documentId: str }, ['documentId']), 'Read the structure of a Google Doc. Needs the Google Docs API.'), operatorOnly: true },
    { ...tool('drive_doc_edit', 'Change a Google Doc', true, ['https://www.googleapis.com/auth/documents'], schema({ documentId: str, revisionId: str, requests: { type: 'array', minItems: 1, maxItems: 500, items: docRequest } }, ['documentId', 'revisionId', 'requests']), 'Change the text of an existing Google Doc, when nobody changed it since revisionId. Needs the Google Docs API.'), operatorOnly: true },
  ] },
  { id: 'slack', name: 'Slack', description: 'Read public channels and send messages as the authorized user.', auth: 'oauth', docs: 'https://docs.slack.dev/authentication/using-pkce/', setup: 'Create a Slack app, enable PKCE, add the shown localhost redirect URL and requested user scopes. This uses user_scope, because Slack desktop redirects cannot request bot scopes.', tools: [
    tool('slack_channels', 'List public channels', false, ['channels:read'], schema({ limit })),
    tool('slack_history', 'Read public channel history', false, ['channels:history'], schema({ channel: str, limit }, ['channel'])),
    tool('slack_send', 'Send a message', true, ['chat:write'], schema({ channel: str, text: content }, ['channel', 'text'])),
  ] },
  { id: 'discord', name: 'Discord', description: 'Give an installed bot access to server channels.', auth: 'token', docs: 'https://discord.com/developers/docs/topics/oauth2', setup: 'Create a Discord bot, install it in your server with the needed channel permissions, and enter its bot token. Reading content may require the Message Content intent. Personal account tokens are not supported.', tools: [
    tool('discord_history', 'Read channel messages', false, [], schema({ channel: str, limit }, ['channel'])),
    tool('discord_send', 'Send a bot message', true, [], schema({ channel: str, text: { ...content, maxLength: 2000 } }, ['channel', 'text'])),
  ] },
  { id: 'whatsapp', name: 'WhatsApp Business', description: 'Send approved templates from a business phone number.', auth: 'token', docs: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started', setup: 'Use a Meta WhatsApp Business system-user access token with whatsapp_business_messaging and a registered phone number ID. This does not connect a personal WhatsApp inbox. Incoming messages need a separate webhook receiver.', tools: [
    tool('whatsapp_template', 'Send an approved template', true, ['whatsapp_business_messaging'], schema({ phoneNumberId: { type: 'string', pattern: '^[0-9]{1,30}$' }, to: { type: 'string', pattern: '^[0-9]{6,20}$' }, template: { type: 'string', pattern: '^[a-z0-9_]{1,512}$' }, language: { type: 'string', pattern: '^[a-zA-Z_]{2,15}$' } }, ['phoneNumberId', 'to', 'template', 'language']), 'Send an approved template without variable parameters. Template approval and WhatsApp business messaging policies apply.'),
  ] },
  { id: 'canva', name: 'Canva', description: 'Browse designs and create a new design.', auth: 'oauth', docs: 'https://www.canva.dev/docs/connect/authentication/', setup: 'Create a public or private Canva integration, enable the requested scopes, and register the exact redirect URL shown here. Use its client ID and client secret.', tools: [
    tool('canva_designs', 'List designs', false, ['design:meta:read'], schema({ query: str })),
    tool('canva_design', 'Get design details', false, ['design:meta:read'], schema({ designId: str }, ['designId'])),
    tool('canva_create', 'Create a document design', true, ['design:content:write'], schema({ title: { ...str, maxLength: 255 } }, ['title'])),
  ] },
  { id: 'notion', name: 'Notion', description: 'Search and read the pages you share with the integration; append to or create pages with a separate permission.', auth: 'token', docs: 'https://developers.notion.com/docs/authorization', setup: 'Create an internal integration at notion.so/profile/integrations, copy its secret, and enter it here. Then open each page or database the agents may use in Notion and add the integration under ••• → Connections; the integration only sees what you share with it.', tools: [
    tool('notion_search', 'Search pages and databases', false, [], schema({ query: { ...str, maxLength: 500 }, limit })),
    tool('notion_page', 'Read page properties', false, [], schema({ pageId: notionId }, ['pageId'])),
    tool('notion_blocks', 'Read page content', false, [], schema({ pageId: notionId }, ['pageId']), 'Read the top-level blocks of a page (up to 100).'),
    tool('notion_query_database', 'List database rows', false, [], schema({ databaseId: notionId, limit }, ['databaseId'])),
    tool('notion_append', 'Append text to a page', true, [], schema({ pageId: notionId, text: content }, ['pageId', 'text']), 'Append Markdown-like text (paragraphs, headings, bullets, to-dos) to the end of a page.'),
    tool('notion_create_page', 'Create a page', true, [], schema({ parentPageId: notionId, title: { ...str, maxLength: 200 }, text: content }, ['parentPageId', 'title']), 'Create a child page under a page shared with the integration.'),
    tool('notion_mark_done', 'Mark a database row done', true, [], schema({ pageId: notionId, property: { ...str, maxLength: 100 }, kind: { type: 'string', enum: ['checkbox', 'status'] }, value: { ...str, maxLength: 100 } }, ['pageId', 'property', 'kind']), 'Tick a checkbox property, or set a status property to the given value (default "Done").'),
  ] },
];
