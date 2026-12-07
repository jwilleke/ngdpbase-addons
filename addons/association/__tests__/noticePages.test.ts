import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const page = (uuid: string) => readFileSync(new URL(`../pages/${uuid}.md`, import.meta.url), 'utf8');

describe('seeded notice pages (#64)', () => {
  const board = page('4c0b6a52-6f6e-4d8b-9a55-3f7f1d0e8a01');
  const post = page('4c0b6a52-6f6e-4d8b-9a55-3f7f1d0e8a02');

  test('Board Notices lists the notices through the plugin, the page "See all" names', () => {
    expect(board).toMatch(/^title: Board Notices$/m);
    expect(board).toMatch(/^addon: association$/m);
    expect(board).toMatch(/\[\{AssociationNotices max='\d+'\}\]/);
  });

  test('Post a Notice shows the Post a notice form, the page the button opens', () => {
    expect(post).toMatch(/^title: Post a Notice$/m);
    expect(post).toMatch(/^addon: association$/m);
    expect(post).toContain("[{Form id='association-notice'}]");
  });
});
