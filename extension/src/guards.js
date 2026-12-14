// What every tool must pass before its handler runs: one table, enforced in one
// place (the tool wrapper in sw.js).
//
// Each handler used to remember to call action() for the pause, grant and attach
// checks, and eight of them did not: tabs_close, group_update, zoom and
// resize_window ran while paused, and group_update renamed a group the person had
// made. A tool missing here is refused, so a new tool cannot skip its guards.
//
//   pause      refused while paused. Read tools run while paused: pausing stops the
//              agent acting, not looking (docs/security-model.md, daemon/policy.mjs).
//   grant      the tab's origin must be granted.
//   ownership  'none'           any tab the agent may drive
//              'owned'          a tab the agent opened
//              'owned-or-target' a tab the agent opened, or the tab the person chose
//              'agent-group'    the tab's group must be one the agent created
//
// tests/unit/guards.test.mjs checks this table against shared/mcp-tools.mjs.

const READ = Object.freeze({ pause: false, grant: true, ownership: 'none' });
const ACT = Object.freeze({ pause: true, grant: true, ownership: 'none' });

export const GUARDS = Object.freeze({
  tabs_list: { pause: false, grant: false, ownership: 'none' },
  page_snapshot: READ,
  page_screenshot: READ,
  page_frames: READ,
  page_find: READ,
  page_get_text: READ,
  page_console: READ,
  page_cursor_position: READ,
  page_wait_for: READ,
  page_pdf: READ,
  update_plan: { pause: false, grant: false, ownership: 'none' },

  page_navigate: ACT,
  page_click: ACT,
  page_type: ACT,
  page_key: ACT,
  page_drag: ACT,
  page_scroll: ACT,
  page_dialog: ACT,
  page_mouse_down: ACT,
  // Pausing releases any press the agent holds (sw.js pause), so mouse_up is not
  // needed while paused.
  page_mouse_up: ACT,
  page_mouse_move: ACT,
  page_hold_key: ACT,
  page_batch: ACT,
  page_select: ACT,
  page_upload: ACT,
  page_drop_files: ACT,
  page_download: ACT,
  page_auth: ACT,
  page_permission: ACT,
  page_clipboard: ACT,

  resize_window: { pause: true, grant: false, ownership: 'owned-or-target' },
  zoom: { pause: true, grant: true, ownership: 'owned-or-target' },
  tabs_create: { pause: true, grant: true, ownership: 'none' },
  tabs_focus: { pause: true, grant: true, ownership: 'none' },
  tabs_close: { pause: true, grant: false, ownership: 'owned' },
  group_update: { pause: true, grant: false, ownership: 'agent-group' },
});

export function guardsFor(tool) {
  return GUARDS[tool] ?? null;
}
