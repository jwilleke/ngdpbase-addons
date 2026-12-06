import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { NOTICE_FORM_ID, noticeForm } from '../forms/noticeForm.js';

const FIELD_TYPES = ['text', 'email', 'tel', 'textarea', 'date', 'time', 'dropdown', 'checkbox', 'hidden', 'section', 'amount', 'checklist', 'lines'];
const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, Record<string, unknown>>;

describe('Post a notice form (#62)', () => {
  test('is submitted only with association-notice-post, a permission the add-on declares', () => {
    expect(noticeForm.submitPermission).toBe('association-notice-post');
    expect(defaults['ngdpbase.permissions.definitions']?.[noticeForm.submitPermission]).toBeDefined();
  });

  test('field names are unique and every type is one the forms add-on knows', () => {
    const names = noticeForm.fields.map(f => f.name);
    expect(new Set(names).size).toBe(names.length);
    for (const f of noticeForm.fields) expect(FIELD_TYPES).toContain(f.type);
    expect(noticeForm.id).toBe(NOTICE_FORM_ID);
    expect(noticeForm.id).toMatch(/^[a-z0-9-]+$/);
  });

  test('asks for the headline, text, audience and both dates, all required, and keeps the record itself', () => {
    expect(noticeForm.fields.map(f => f.name)).toEqual(['headline', 'text', 'audience', 'showFrom', 'showUntil']);
    for (const f of noticeForm.fields) expect(f).toMatchObject({ required: true });
    expect(noticeForm.fields.find(f => f.name === 'audience')).toMatchObject({ type: 'dropdown', options: ['Residents', 'Owners only'] });
    expect(noticeForm).toMatchObject({ store: false, notify: false });
  });
});
