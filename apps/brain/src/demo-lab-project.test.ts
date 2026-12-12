import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rememberedProject } from './ui/demo-lab/project.ts';

const SALES = { key: 'SALES', name: 'Sales' };
const SUP = { key: 'SUP', name: 'Support' };
const issue = (issueKey: string) => ({ issueKey });

test('after a reload, the project of the newest demo issue is picked again', () => {
  assert.equal(rememberedProject([SALES, SUP], [issue('SUP-1'), issue('SALES-33')]), 'SALES');
});

test('with no demo issue yet, a site with one project picks it', () => {
  assert.equal(rememberedProject([SALES], []), 'SALES');
});

test('with no demo issue and several projects, nothing is guessed', () => {
  assert.equal(rememberedProject([SALES, SUP], []), '');
});

test('a demo issue in a project the person can no longer create issues in is not picked', () => {
  assert.equal(rememberedProject([SUP], [issue('SALES-33')]), 'SUP');
  assert.equal(rememberedProject([SUP, { key: 'OPS', name: 'Ops' }], [issue('SALES-33')]), '');
});
