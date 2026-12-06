/**
 * The Post a notice form (https://github.com/jwilleke/ngdpbase-addons/issues/62): a notice for the
 * residents on Home or for the owners' page. Submitted only by a holder of association-notice-post
 * (ngdpbase#2548); the add-on's handler asks it again, records `notice-post` and keeps the notice
 * (NoticeManager).
 */

export const NOTICE_FORM_ID = 'association-notice';

export const noticeForm = {
  id: NOTICE_FORM_ID,
  title: 'Post a notice',
  description: 'A notice shows from the first date to the last date, both included. Plain text only: markup is shown as typed.',
  submitPermission: 'association-notice-post',
  // The add-on's handler keeps the record (#62).
  store: false,
  notify: false,
  fields: [
    { name: 'headline', type: 'text', label: 'Headline', required: true },
    { name: 'text', type: 'textarea', label: 'Notice', required: true },
    { name: 'audience', type: 'dropdown', label: 'Who it is for', required: true, options: ['Residents', 'Owners only'],
      description: 'Residents are owners and occupants, and see it on Home. Owners only see it on the owners\' page.' },
    { name: 'showFrom', type: 'date', label: 'Show from', required: true },
    { name: 'showUntil', type: 'date', label: 'Show until', required: true }
  ]
} as const;
