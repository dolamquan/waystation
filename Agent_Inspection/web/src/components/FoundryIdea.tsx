import { useState, type FormEvent } from 'react';
import { api, type FoundryCard, type FoundryTicketDetail } from '../api.ts';
import { useBusy, type Act } from './FoundryControls.tsx';
import { Icon } from './Icon.tsx';

/** What the refiner still needs to know before it can plan. */
export function IdeaQuestions({ card, act }: { readonly card: FoundryCard; readonly act: Act }) {
  const { busy, run } = useBusy(act);
  const [texts, setTexts] = useState<readonly string[]>(() => card.questions.map(() => ''));
  const put = (index: number, text: string) => setTexts((current) => current.map((old, at) => (at === index ? text : old)));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api.foundryAction(card.id, { action: 'answers', epoch: card.epoch, texts: [...texts] }), 'Answers sent');
  };
  return <form className="foundry-form foundry-callout" onSubmit={submit} aria-label="Questions about this idea">
    {card.questions.map((question, index) => <div key={question.text} className="foundry-form">
      <label><strong>{question.text}</strong>{question.recommendation && <small>The agent recommends: {question.recommendation}</small>}
        <input value={texts[index]} onChange={(event) => put(index, event.target.value)} maxLength={4000} required /></label>
      <div className="foundry-actions">{question.options.map((option) => <button key={option} type="button" className="btn" aria-pressed={texts[index] === option} onClick={() => put(index, option)}>{option}</button>)}</div>
    </div>)}
    <div className="foundry-actions"><button className="btn btn-go" type="submit" disabled={busy || texts.some((text) => !text.trim())}>Send answers</button></div>
  </form>;
}

/** The plan, and the one approval that queues all of its tickets. */
export function IdeaPlan({ card, detail, act }: { readonly card: FoundryCard; readonly detail: FoundryTicketDetail; readonly act: Act }) {
  const { busy, run } = useBusy(act);
  const [change, setChange] = useState('');
  const { plan, hash } = detail;
  if (!plan) return null;
  const count = plan.tickets.length === 1 ? 'the ticket' : `all ${plan.tickets.length} tickets`;
  const revise = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api.foundryAction(card.id, { action: 'revise', epoch: card.epoch, text: change }), 'Sent. The agent will update the plan.');
  };
  return <>
    <h3>Plan</h3>
    <p className="foundry-body">{plan.spec}</p>
    <ol className="foundry-plan">{plan.tickets.map((ticket, index) => <li key={index}>
      <strong>{index + 1}. {ticket.title}</strong>{ticket.difficulty && <small> · {ticket.difficulty}</small>}{ticket.after !== null && <small> · builds on {ticket.after}</small>}
      <p>{ticket.body}</p>
      <ul>{ticket.acceptance.map((item) => <li key={item}>{item}</li>)}</ul>
    </li>)}</ol>
    {plan.outOfScope.length > 0 && <><h3>Left out</h3><ul>{plan.outOfScope.map((item) => <li key={item}>{item}</li>)}</ul></>}
    {card.status === 'proposed' && <>
      <div className="foundry-actions"><button className="btn btn-go" disabled={busy} onClick={() => void run(() => api.foundryAction(card.id, { action: 'accept', hash }), 'Approved. The tickets are queued.')}>
        <Icon name="check" size={15} />Approve and queue {count}</button></div>
      <form className="foundry-form" onSubmit={revise}>
        <label>Or say what should change<textarea value={change} onChange={(event) => setChange(event.target.value)} rows={3} maxLength={4000} /></label>
        <div className="foundry-actions"><button className="btn" type="submit" disabled={busy || !change.trim()}>Ask for changes</button></div>
      </form>
    </>}
  </>;
}
