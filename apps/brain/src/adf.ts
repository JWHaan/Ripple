/** Atlassian Document Format builders for the Jira issues Brain opens. Pure. */
import type { AdfBlock, AdfDocument, AdfInline } from './types.ts';

type AdfPanel = Extract<AdfBlock, { type: 'panel' }>;

export const adfText = (value: string, strong = false): AdfInline => (strong ? { type: 'text', text: value, marks: [{ type: 'strong' }] } : { type: 'text', text: value });
export const adfCode = (value: string): AdfInline => ({ type: 'text', text: value, marks: [{ type: 'code' }] });
export const adfMention = (accountId: string): AdfInline => ({ type: 'mention', attrs: { id: accountId } });
export const adfLink = (value: string, href: string): AdfInline => ({ type: 'text', text: value, marks: [{ type: 'link', attrs: { href } }] });
export const adfParagraph = (...content: AdfInline[]): Extract<AdfBlock, { type: 'paragraph' }> => ({ type: 'paragraph', content });
export const adfHeading = (value: string): Extract<AdfBlock, { type: 'heading' }> => ({ type: 'heading', attrs: { level: 3 }, content: [adfText(value)] });

export function adfDocument(content: AdfBlock[]): AdfDocument {
  return { type: 'doc', version: 1, content };
}

/** A bullet list where each item is one paragraph. */
export function adfBullets(items: readonly (readonly AdfInline[])[]): AdfBlock {
  return {
    type: 'bulletList',
    content: items.map((inline) => ({ type: 'listItem' as const, content: [adfParagraph(...inline)] })),
  };
}

export const adfPanel = (panelType: AdfPanel['attrs']['panelType'], ...content: AdfPanel['content'][number][]): AdfPanel => ({ type: 'panel', attrs: { panelType }, content });
