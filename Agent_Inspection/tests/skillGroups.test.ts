import { expect, test } from 'vitest';
import { groupBySource } from '../web/src/library/skillGroups.ts';
import type { LibrarySkill } from '../web/src/library/skillsApi.ts';

const skill = (id: string, source: string) => ({ id, name: id, description: '', source, editable: source === 'waystation' }) as LibrarySkill;

test('lists editable skills first, then local ones, then plugins by name', () => {
  const groups = groupBySource([skill('a', 'plugin:slack'), skill('b', 'user'), skill('c', 'plugin:ecc'), skill('d', 'waystation')]);
  expect(groups.map((group) => group.source)).toEqual(['waystation', 'user', 'plugin:ecc', 'plugin:slack']);
});

test('keeps same-named skills from different plugins in their own groups, in the order given', () => {
  const groups = groupBySource([skill('1', 'plugin:discord'), skill('2', 'plugin:discord'), skill('3', 'plugin:telegram')]);
  expect(groups.map((group) => group.skills.map((s) => s.id))).toEqual([['1', '2'], ['3']]);
});

test('returns no groups when nothing matches', () => {
  expect(groupBySource([])).toEqual([]);
});
