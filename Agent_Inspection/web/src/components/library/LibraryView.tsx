import { useState } from 'react';
import type { Agent } from '../../api.ts';
import { SectionTabs, type SectionTab } from '../SectionTabs.tsx';
import { DocsPanel } from './DocsPanel.tsx';
import { IntegrationsPanel } from './IntegrationsPanel.tsx';
import { KnowledgePanel } from './KnowledgePanel.tsx';
import { NotificationsPanel } from './NotificationsPanel.tsx';
import { SkillsPanel } from './SkillsPanel.tsx';

export interface LibraryPanelProps {
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
}

type Tab = 'skills' | 'docs' | 'knowledge' | 'integrations' | 'notifications';

const TABS: readonly SectionTab<Tab>[] = [
  { id: 'skills', label: 'Skills', icon: 'skill', description: 'Instructions to reuse' },
  { id: 'docs', label: 'Context docs', icon: 'file', description: 'Notes for the task' },
  { id: 'knowledge', label: 'Notes & knowledge', icon: 'notebook', description: 'Obsidian and Notion' },
  { id: 'integrations', label: 'Tools & plugins', icon: 'plug', description: 'Useful connections' },
  { id: 'notifications', label: 'Notifications', icon: 'bell', description: 'Updates from your agents' },
];

/** Everything an agent can be given at launch, managed in one place. */
export function LibraryView({ agents, notify, initialTab = 'skills' }: LibraryPanelProps & { readonly agents: readonly Agent[]; readonly initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const current = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <section className="library-view" aria-label="Agent library">
      <SectionTabs tabs={TABS} value={tab} onChange={setTab} label="Library sections" panelId="library-panel" />
      <div id="library-panel" role="tabpanel" aria-label={current.label} className="library-panel">
        {tab === 'skills' && <SkillsPanel notify={notify} />}
        {tab === 'docs' && <DocsPanel notify={notify} />}
        {tab === 'knowledge' && <KnowledgePanel agents={agents} notify={notify} />}
        {tab === 'integrations' && <IntegrationsPanel notify={notify} />}
        {tab === 'notifications' && <NotificationsPanel notify={notify} />}
      </div>
    </section>
  );
}
