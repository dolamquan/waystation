import type { ReviewCommentView, ReviewFile } from '../../../../shared/review.ts';

export type FileOrder = 'risk' | 'reading';

interface ReviewFileListProps {
  readonly files: readonly ReviewFile[];
  readonly comments: readonly ReviewCommentView[];
  readonly selected?: string;
  readonly order: FileOrder;
  readonly hideViewed: boolean;
  readonly onOrder: (order: FileOrder) => void;
  readonly onHideViewed: (hide: boolean) => void;
  readonly onSelect: (path: string) => void;
  readonly onViewed: (file: ReviewFile, viewed: boolean) => void;
}

const STATUS: Record<ReviewFile['status'], string> = { added: 'A', deleted: 'D', modified: 'M', renamed: 'R' };

export function orderFiles(files: readonly ReviewFile[], order: FileOrder): ReviewFile[] {
  return [...files].sort((a, b) => (order === 'risk'
    ? b.riskScore - a.riskScore || a.path.localeCompare(b.path)
    : a.readingRank - b.readingRank || a.path.localeCompare(b.path)));
}

function split(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf('/');
  return at < 0 ? { dir: '', name: path } : { dir: path.slice(0, at + 1), name: path.slice(at + 1) };
}

/** Left column: changed files sorted by risk (or reading order), with flags, comment counts and a viewed box. */
export function ReviewFileList({ files, comments, selected, order, hideViewed, onOrder, onHideViewed, onSelect, onViewed }: ReviewFileListProps) {
  const shown = orderFiles(files, order).filter((file) => !hideViewed || !file.viewed || file.path === selected);
  const viewed = files.filter((file) => file.viewed).length;
  return (
    <nav className="review-files" aria-label="Changed files">
      <div className="review-files-head">
        <div className="review-segmented" role="group" aria-label="Sort files">
          <button aria-pressed={order === 'risk'} onClick={() => onOrder('risk')}>By risk</button>
          <button aria-pressed={order === 'reading'} onClick={() => onOrder('reading')} title="Types → core → API → UI → config → tests → docs">Reading order</button>
        </div>
        <label className="review-check"><input type="checkbox" checked={hideViewed} onChange={(event) => onHideViewed(event.target.checked)} />Hide viewed ({viewed}/{files.length})</label>
      </div>
      <ul>
        {shown.map((file) => {
          const { dir, name } = split(file.path);
          const count = comments.filter((comment) => comment.path === file.path && comment.state === 'pending').length;
          const worst = file.risk.find((flag) => flag.severity === 'high') ?? file.risk.find((flag) => flag.severity === 'medium');
          return (
            <li key={file.path} className={`review-file ${file.path === selected ? 'review-file-active' : ''} ${file.viewed ? 'review-file-viewed' : ''}`}>
              <input type="checkbox" checked={file.viewed} aria-label={`Mark ${file.path} viewed`} onChange={(event) => onViewed(file, event.target.checked)} />
              <button onClick={() => onSelect(file.path)} title={file.path} aria-current={file.path === selected ? 'true' : undefined}>
                <span className={`review-status review-status-${file.status}`} aria-label={file.status}>{STATUS[file.status]}</span>
                <span className="review-file-name">{dir && <span className="muted">{dir}</span>}<strong>{name}</strong></span>
                <span className="review-file-meta">
                  {worst && <span className={`review-flag review-flag-${worst.severity}`} title={file.risk.map((flag) => flag.message).join('\n')}>{worst.kind}{file.risk.length > 1 ? ` +${file.risk.length - 1}` : ''}</span>}
                  {count > 0 && <span className="review-count" title={`${count} pending comment(s)`}>{count}</span>}
                  <span className="review-stat"><span className="add">+{file.additions}</span> <span className="del">−{file.deletions}</span></span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {shown.length === 0 && <p className="review-note">{files.length ? 'Every file is marked viewed.' : 'No changes in this scope.'}</p>}
    </nav>
  );
}
