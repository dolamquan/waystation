import { useState, type FormEvent } from 'react';
import { api, type FoundryBoard } from '../api.ts';
import { useBusy, type Act } from './FoundryControls.tsx';

interface Props { readonly board: FoundryBoard; readonly act: Act; readonly onClose: () => void }

function Token({ act, onClose }: Omit<Props, 'board'>) {
  const { busy, run } = useBusy(act);
  const [token, setToken] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.connectPhone(token), 'Bot saved. Now link your account.')) setToken('');
  };
  return <form className="workspace-panel foundry-form" onSubmit={(event) => void submit(event)} aria-label="Connect phone">
    <ol className="foundry-steps">
      <li>In Telegram, open <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a> and send <code>/newbot</code>.</li>
      <li>Pick any name. BotFather replies with a token.</li>
      <li>Paste the token here. It is saved only on this machine.</li>
    </ol>
    <label>Bot token<input type="password" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="off" required autoFocus />
      <small>Use a bot made just for Foundry. Your ideas, questions and plans pass through Telegram’s servers.</small></label>
    <div className="foundry-actions">
      <button className="btn btn-go" type="submit" disabled={busy || !token.trim()}>Save bot</button>
      <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
    </div>
  </form>;
}

function Linking({ board }: Pick<Props, 'board'>) {
  const { botName, code } = board.phone;
  return <>
    {!board.running && <p className="foundry-problem">Start Foundry first. The bot only listens while Foundry is on.</p>}
    <p>On your phone, open <a href={`https://t.me/${botName}?start=${code}`} target="_blank" rel="noopener noreferrer">@{botName}</a> in Telegram and send this message. The code works once, for 15 minutes.</p>
    <pre>{`/start ${code}`}</pre>
    <p>Whoever sends it controls Foundry, so keep it to yourself.</p>
  </>;
}

/** Links one Telegram account, so ideas, questions, approvals and alerts work from a phone. */
export function PhonePanel({ board, act, onClose }: Props) {
  const { busy, run } = useBusy(act);
  const { status, botName, name, problem } = board.phone;
  if (status === 'off') return <Token act={act} onClose={onClose} />;
  return <section className="workspace-panel foundry-callout" aria-label="Phone">
    {status === 'waiting' && <Linking board={board} />}
    {status === 'expired' && <p>The code ran out before it was used.</p>}
    {status === 'linked' && <p>Linked to <strong>{name}</strong> through @{botName}. Only that account can give orders. {board.running ? 'Send the bot /help to see what it can do.' : 'It answers once Foundry is started.'}</p>}
    {problem && <p className="foundry-problem" role="status">{problem}</p>}
    <div className="foundry-actions">
      {status !== 'linked' && <button className="btn" disabled={busy} onClick={() => void run(() => api.connectPhone(), 'New code ready')}>Get a new code</button>}
      <button className="btn" disabled={busy} onClick={() => void run(api.disconnectPhone, 'Phone disconnected')}>Disconnect</button>
      <button className="btn btn-ghost" onClick={onClose}>Close</button>
    </div>
  </section>;
}
