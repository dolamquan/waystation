import type { DiffFile, DiffFileStatus, DiffHunk, DiffLine } from '../../shared/review.ts';

/** Hunk lines kept per file; a larger diff is cut short and marked truncated. */
export const MAX_LINES_PER_FILE = 4000;

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface FileDraft {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  lineCount: number;
  truncated: boolean;
}

interface HunkDraft {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
  oldNo: number;
  newNo: number;
}

/** "a/src/x.ts" → "src/x.ts"; "/dev/null" → undefined. */
function stripSide(raw: string): string | undefined {
  const path = raw.replace(/\t.*$/, '').trim();
  if (path === '/dev/null') return undefined;
  return path.replace(/^[ab]\//, '');
}

/** "diff --git a/x b/x": both halves have equal length when the path did not change, so prefer the middle split. */
function pathsFromGitHeader(line: string): { from: string; to: string } {
  const rest = line.slice('diff --git '.length);
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === ' ' && rest.slice(half + 1).startsWith('b/')) {
    return { from: rest.slice(0, half).replace(/^a\//, ''), to: rest.slice(half + 3) };
  }
  const at = rest.indexOf(' b/');
  if (at < 0) return { from: rest, to: rest };
  return { from: rest.slice(0, at).replace(/^a\//, ''), to: rest.slice(at + 3) };
}

function newFile(line: string): FileDraft {
  const { from, to } = pathsFromGitHeader(line);
  return { path: to, ...(from !== to ? { oldPath: from } : {}), status: from !== to ? 'renamed' : 'modified', binary: false, additions: 0, deletions: 0, hunks: [], lineCount: 0, truncated: false };
}

function closeHunk(file: FileDraft, hunk: HunkDraft | undefined): void {
  if (!hunk) return;
  file.hunks.push({ header: hunk.header, oldStart: hunk.oldStart, newStart: hunk.newStart, lines: hunk.lines });
}

function finish(file: FileDraft): DiffFile {
  return {
    path: file.path,
    ...(file.oldPath && file.oldPath !== file.path ? { oldPath: file.oldPath } : {}),
    status: file.status,
    binary: file.binary,
    additions: file.additions,
    deletions: file.deletions,
    hunks: file.hunks,
    ...(file.truncated ? { truncated: true } : {}),
  };
}

/** Header lines between "diff --git" and the first hunk: status, renames and binary markers. */
function applyHeader(file: FileDraft, line: string): void {
  if (line.startsWith('new file mode')) file.status = 'added';
  else if (line.startsWith('deleted file mode')) file.status = 'deleted';
  else if (line.startsWith('rename from ')) { file.oldPath = line.slice('rename from '.length); file.status = 'renamed'; }
  else if (line.startsWith('rename to ')) { file.path = line.slice('rename to '.length); file.status = 'renamed'; }
  else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) file.binary = true;
  else if (line.startsWith('+++ ')) { const to = stripSide(line.slice(4)); if (to) file.path = to; }
}

function hunkLine(file: FileDraft, hunk: HunkDraft, line: string): void {
  const marker = line[0];
  if (marker === '+') file.additions++;
  else if (marker === '-') file.deletions++;
  if (file.lineCount >= MAX_LINES_PER_FILE) { file.truncated = true; return; }
  file.lineCount++;
  const text = line.slice(1);
  if (marker === '+') hunk.lines.push({ kind: 'add', text, newNo: hunk.newNo++ });
  else if (marker === '-') hunk.lines.push({ kind: 'del', text, oldNo: hunk.oldNo++ });
  else if (marker === '\\') hunk.lines.push({ kind: 'note', text: line.slice(2) });
  else hunk.lines.push({ kind: 'ctx', text, oldNo: hunk.oldNo++, newNo: hunk.newNo++ });
}

/** Parses `git diff` output (unified, with git headers) into files, hunks and numbered lines. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: FileDraft | undefined;
  let hunk: HunkDraft | undefined;
  const flush = () => {
    if (!file) return;
    closeHunk(file, hunk);
    files.push(finish(file));
    file = undefined;
    hunk = undefined;
  };
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) { flush(); file = newFile(line); continue; }
    if (!file) continue;
    const header = HUNK_HEADER.exec(line);
    if (header) {
      closeHunk(file, hunk);
      const oldStart = Number(header[1]);
      const newStart = Number(header[2]);
      hunk = { header: line, oldStart, newStart, lines: [], oldNo: oldStart, newNo: newStart };
      continue;
    }
    if (!hunk) { applyHeader(file, line); continue; }
    if (line === '') continue;
    hunkLine(file, hunk, line);
  }
  flush();
  return files;
}

/** Text of the selected lines on one side of a file's diff, joined with newlines. */
export function linesOf(file: DiffFile, side: 'new' | 'old', start: number, end: number): string {
  const out: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const no = side === 'new' ? line.newNo : line.oldNo;
      const onSide = side === 'new' ? line.kind !== 'del' : line.kind !== 'add';
      if (no !== undefined && onSide && no >= start && no <= end) out.push(line.text);
    }
  }
  return out.join('\n');
}
