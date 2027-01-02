# Research

The **Research** tab is a workspace for reading and note-taking. A project holds the sources and notes for one question, and a conversation about them with a coding agent. There is no API key: the agent is a Claude or Copilot session that uses the sign-in you already have, and its usage counts towards that plan.

## Using it

The library, a note, a source and the chat sit side by side. The buttons at the top right show or hide each one, and the button at the left of the top bar collapses Waystation's own sidebar to icons. Both choices are remembered. A narrow window shows one pane at a time.

- **Sources.** Paste a link, an arXiv id or a DOI, search arXiv, choose files (PDF, Markdown, HTML, text; up to 40 MB) or paste text. Each source gets an id such as `S1`. arXiv's own search ranks loosely: for a paper you know by name, paste its link or id, or ask the agent to find it.
- **PDF.** Zoom with the buttons above the page, or with Ctrl and the wheel; the percentage fits the page to the width again. Scanned PDFs have no text to select.
- **Ask.** Tick sources to focus the next question on them. Answers cite pages, for example `S1 p.4`; click a citation to see its evidence beside the text: the passage the claim rests on, with a button that opens the page. Links in an answer can be added as sources with one click.
- **My sources or the web.** Choose above the message box what an answer may use; the project remembers it. *My sources* switches the agent's web tools off and leaves out pages it read on the web before, and it says what your sources leave open. *Sources + web* also searches the web. *Find sources* always uses the web.
- **Web citations.** Each page the agent opens is kept as it was read and gets an id such as `W1`. Claims cite it like a paper, `W1` in blue beside `S1` in green, and a click shows the words behind the claim, checked against the kept text, with a link to the live page. The pages an answer cites are listed under it, one click away from being sources. All of them are under **Web pages** in the library. A page is read again when its copy is older than a day. Pages that need a sign-in or a browser to show their text cannot be read.
- **Pictures.** Ask to see something, and the agent can show a picture from the web or a whole page of one of your PDFs. Paste, drop or attach (**+**) your own pictures to ask about them; other files you drop there become sources.
- **Replies.** **Copy** takes the text without the hidden quotes, **Save as note** makes a note of it.
- **Evidence.** In a reply the agent names the words it relied on, and Waystation looks them up in the source: *Quoted by the agent* means they are really there. Notes, and replies without a quote, show the *closest passage* on the cited page instead, found by comparing words; it can miss, so open the page when it matters. Scanned PDFs have no text to search.
- **Tasks.** *Find sources*, *Literature review*, *Deep dive*, *Compare* and *Visualise* are ready-made requests. *Literature review*, *Deep dive* and *Compare* save their result as a note.
- **Visuals.** Replies and notes show tables, LaTeX equations, and charts, diagrams or interactive models the agent draws. Use the button under a visual to enlarge it.
- **Search.** The box above the library searches the words inside sources and notes, and the vault when the project has one. A result opens at its page.
- **Notes.** A note opens as a page: title, when it was edited, its length and any properties (the `--- … ---` block), then the text. Click the title to rename it, **Edit** or double-click the text to write. Tables, equations and visuals stay drawn while you edit; **Edit table** opens a grid, and the toolbar inserts tables, equations and callouts. Long notes have a contents menu. The font menu under **⋯** is for all notes, the one in the toolbar for the selected text. Notes save as you type. If the agent changed a note while you were editing it, nothing is overwritten: load its version, or keep yours as a copy.
- **From a source.** Select a passage, then **Quote in note** copies it with its citation into the open note, and **Ask about this** puts it in the message box. **Take notes** starts a note with headings for that source.
- **Links.** `[[Note name]]` opens a note of the project, or anything in its vault. `[[Paper.pdf#page=4]]` opens a paper in the vault at a page.

## Google Docs

- **Shared documents.** Paste the link of a Google Doc, Sheet or Slides file that "Anyone with the link" can open. No sign-in is needed.
- **Private documents.** **Add a source → Google Docs** connects your account, then lists and searches your documents. Waystation has no Google app of its own, so you make an OAuth client once; the steps are shown there. While Google lists that app as "Testing", the sign-in ends after 7 days and you connect again. Private Sheets are not supported: download them as CSV.
- **In the chat.** Paste a document's link in a question, or ask to see one that is already a source. It is drawn in the chat as it is now, with its headings, lists, tables and pictures. Click a paragraph to edit it; **Save to Google Docs** writes it to the real document. This needs a connected account with the Google Docs API turned on. Without one, a shared document is shown but cannot be edited. Only the first tab of a document is shown; comments, suggested edits, headers and footnotes are not, and a paragraph with suggested edits can only be changed in Google Docs.
- **Changes by the agent.** Ask for a change, such as "shorten the introduction". The agent shows the words before and after, and nothing is written until you click **Apply to Google Doc**. If the document changed in the meantime, Google refuses the change and nothing is overwritten. Changes are to words, headings and bullets; other formatting is done in Google Docs. To undo a change, use the version history there.
- **Updates.** The text is copied when you add it. **⋯ → Update from Google** reads it again.
- **Notes.** **⋯ → Save as Google Doc** under a note makes a new document with its sources listed. Visuals and pictures are left out and named. Later changes to the note do not reach that document.

The agent never holds this sign-in. Through Waystation it reads only the documents you added as sources, and it can only suggest changes. The sign-in itself can read your Drive, create files and edit your Google Docs. In a **Sources + web** question, as with every source, text the agent read could end up in a web address it opens; choose **My sources** for confidential documents. An account connected before editing existed has to be disconnected and connected again. A Drive account connected under Architecture → App access is used too, when it has the permissions.

## Obsidian vaults

Open **Vaults** on the Research page (or Library → Notes & knowledge). A vault is an ordinary folder, so Obsidian does not have to be running, and what Waystation writes appears there.

- **Add a vault** makes a new one, or connects one you have. Vaults Obsidian knows are listed to connect with one click.
- **Files** lists what is inside. Drop PDFs, Markdown or text files to add them, search inside them, and **Move** a file to another folder or vault.
- **Used by** gives the vault to one agent, or to every agent working in a folder. An agent's own vault comes first, then its folder's, then the default vault. An agent's vault can also be chosen in its details. *No vault* keeps an agent out of every vault. Folders count for agents that Waystation starts; a session that connects to the Waystation MCP by itself uses the default vault.
- **Permissions** sets whether agents may read the vault, and whether they may add notes in one folder.
- **Move** takes the whole folder somewhere else, and everything that uses it follows. Close Obsidian first if the vault is open there. If you moved a vault yourself, **Show where it is** points Waystation at the new place.
- **Disconnect** forgets the vault and touches no files.
- **Plugins.** Text from papers and agents ends up in the vault as Markdown. Obsidian loads remote images in it, and plugins that run code from notes, such as Dataview's JavaScript queries or Templater, would run code found there. Leave those off in a vault you share with agents.

Obsidian has no command for adding a vault. When it is closed, Waystation adds the vault to its list; when it is running, use *Open folder as vault* there once.

A research project can keep its notes in a vault: choose it when you make the project, or under **Edit**. The notes move to `Research/<project>/` in the vault, and the project's agent can search and read the whole vault, if its permissions allow that. It still writes only in the project's own notes folder. Deleting the project leaves the notes in the vault. **Add a source → From a vault** uses a paper or note you already have, and **Save to vault** under a source's **⋯** copies it there. In a project without a vault, **Copy to Obsidian** under a note's **⋯** copies that note and a list of the sources it cites into the default vault. Pictures and visuals stay in Waystation: the copy names them, and a note kept in a vault shows them only here.

The conversation continues with the same agent after a restart. **New conversation** clears it and lets you choose another agent; sources and notes stay.

The model menu under the message box works at any time. Pick another model, or choose *Custom…* and type its name, and the next message uses it with the conversation kept. Moving between Claude and Copilot needs a new conversation. The list comes from your signed-in account, so new models appear by themselves (see *Claude models* in the README).

## What the agent can do

Papers and web pages can contain text that tries to instruct an agent, so a research agent runs with less access than your other agents (`daemon/managed/researchGuard.ts`):

- No shell, no sub-agents and no MCP servers.
- Reads files only in its own project folder. With a vault chosen for the project, it can also search and read that vault through two read-only tools.
- Writes only Markdown notes (`notes/<name>.md`, which is a folder in the vault when the project uses one) and visuals (`visuals/<name>.html`). Sources are read-only.
- Visuals run in a sandboxed frame that blocks requests, storage and access to Waystation (`daemon/research/visualFrame.ts`), so they cannot load outside libraries such as D3 or Three.js.
- Gets your question and the passages as plain text: a file path such as `@notes.txt` in a paper is never opened.
- Uses the web only when the question allows it. It searches, and opens public pages through Waystation, which refuses addresses on this machine or network and keeps what was read.
- Shows only pictures that Waystation has saved in the project. A picture linked straight from the web is not loaded, so a hostile page cannot use one to send data out of your browser.

The limits stay when a session is resumed. A research agent cannot be delegated or handed off to a terminal, because its conversation would continue there without them.

Codex is not offered here. Its sandbox stops shell commands from writing outside the project, but lets them read the whole disk, so a hostile source could have it read private files.

One risk remains: while a question may use the web, the agent can also send text out in a search or a link, and browsers cannot fully close WebRTC to a visual's script. A hostile source could try to have it send what is in the project, or in the vault the project uses. *My sources* closes the first of these, but a link in any answer can still carry text to its site when you click it: hover over a link to see where it leads. Keep confidential material out of projects, and out of vaults linked to projects, that also hold sources you do not trust.

## Files

Projects live in `%LOCALAPPDATA%\agent-tower\research\<id>\`:

```text
SOURCES.md          what each source is
sources/S1.md       extracted text, with a [page N] line before each PDF page
sources/S1.pdf      the original
sources/W1.md       a web page the agent opened, as it was read
images/I1.png       pictures from the web, and those you sent
notes/<name>.md     your notes and the agent's
visuals/<name>.html charts and diagrams the agent made
chat.jsonl          the conversation
```

This is retrieval-augmented, without embeddings. Waystation keeps a full-text index of sources, notes and vaults on this machine. Each question is sent with the passages that match it best, and the agent searches further when it needs to, so it rarely has to open whole files. The index matches words, not meanings: if a search misses, try the words the paper itself would use. Changed files are read again by themselves; a large vault of PDFs takes a while the first time. Text inside figures and scanned pages is not extracted; the agent opens the PDF itself for scanned documents.
