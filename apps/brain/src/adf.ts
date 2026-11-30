/** Atlassian Document Format builders for the Jira issues Brain opens. Pure. */
import type { AdfBlock, AdfDocument, AdfInline } from './types.ts';

export const adfText = (value: string, strong = false): AdfInline => (strong ? { type: 'text', text: value, marks: [{ type: 'strong' }] } : { type: 'text', text: value });
export const adfLink = (value: string, href: string): AdfInline => ({ type: 'text', text: value, marks: [{ type: 'link', attrs: { href } }] });
export const adfParagraph = (...content: AdfInline[]): Extract<AdfBlock, { type: 'paragraph' }> => ({ type: 'paragraph', content });
export const adfHeading = (value: string): AdfBlock => ({ type: 'heading', attrs: { level: 3 }, content: [adfText(value)] });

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
