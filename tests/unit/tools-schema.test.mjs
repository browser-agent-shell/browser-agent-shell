// Tool surface contract: the 13 tools an agent can see, checked against the phase
// spec and the README rather than against themselves.
//
// The schemas are the safety boundary that runs before any Chrome call, so the
// constraints are asserted here: page_click takes ref XOR {x,y}, no tool has a
// `mode`, no tool can touch the overlay/cursor, reads are marked read-only, and
// everything is plain serialisable JSON.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  READ_TOOL_NAMES,
  TOOLS,
  TOOL_NAMES,
  toolList,
  validate,
  validateArgs,
} from '../../shared/mcp-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PHASE = fs.readFileSync(path.join(ROOT, 'plans/20261212-2140-build-extension/phase-05-daemon-mcp.md'), 'utf8');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

/** The tool names phase 05 T05.1 lists, in the three intent groups. */
function phaseToolNames() {
  const section = PHASE.slice(PHASE.indexOf('### T05.1'), PHASE.indexOf('### T05.2'));
  assert.ok(section.length > 0, 'T05.1 section exists');
  const lines = section
    .split('\n')
    .filter((line) => /^\*\*(Đọc|Hành động|Quản lý):\*\*/.test(line.trim()));
  assert.equal(lines.length, 3, 'T05.1 lists read, act and manage tools');
  return lines.flatMap((line) => [...line.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]));
}

/** Backticked tokens in README §6 tables, with `a/b` rows split into both names. */
function readmeToolTokens() {
  // The section that lists the tools is "What the agent can do". It used to be
  // numbered 6 and called "Tool surface"; the README was rewritten around behaviour
  // and the numbering moved, so this finds the section by what it is for rather than
  // by its number. (The anchors were still the numbered ones, so this test failed at
  // HEAD with "README no longer has the tool tables" - repaired here, 2026-12-13.)
  const start = README.indexOf('## What the agent can do');
  const end = README.indexOf('## What keeps you in control');
  if (start < 0 || end < 0) throw new Error('README no longer has the tool tables where this test looks for them');
  const section = README.slice(start, end);
  const tokens = [];
  for (const line of section.split('\n')) {
    if (!line.trimStart().startsWith('|')) continue;
    for (const match of line.matchAll(/`([a-z_/]+)`/g)) {
      if (match[1] === 'eN') continue;
      tokens.push(...match[1].split('/'));
    }
  }
  return tokens;
}

function collectPropertyKeys(node, keys = new Set()) {
  if (node === null || typeof node !== 'object') return keys;
  if (Array.isArray(node)) {
    for (const item of node) collectPropertyKeys(item, keys);
    return keys;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && value && typeof value === 'object') {
      for (const property of Object.keys(value)) keys.add(property);
    }
    collectPropertyKeys(value, keys);
  }
  return keys;
}

test('the tool surface is phase 05 plus the parity plan, and nothing else', () => {
  const phaseNames = phaseToolNames();

  // Phase 05 enumerated 14 names while saying 13. `tabs_select` is the one left
  // out: its whole capability is the `tabId` parameter every other tool already
  // has. That decision stands.
  const missingFromPhase05 = phaseNames.filter((name) => !TOOL_NAMES.includes(name));
  assert.deepEqual(missingFromPhase05, ['tabs_select'], 'only tabs_select is deliberately not exposed');

  // Everything beyond phase 05 has to be accounted for by the parity plan, so a
  // tool cannot be added without the plan saying so.
  const beyondPhase05 = TOOL_NAMES.filter((name) => !phaseNames.includes(name));
  assert.deepEqual(
    beyondPhase05.sort(),
    [
      'page_auth',
      'page_batch',
      'page_clipboard',
      'page_console',
      'page_cursor_position',
      'page_dialog',
      'page_download',
      'page_drop_files',
      'page_find',
      'page_get_text',
      'page_hold_key',
      'page_mouse_down',
      'page_mouse_move',
      'page_mouse_up',
      'page_pdf',
      'page_permission',
      'page_select',
      'page_upload',
      'page_wait_for',
      'resize_window',
      'tabs_focus',
      'update_plan',
      'zoom',
    ],
    'new tools must be named in plans/20261212-2300-parity-gaps',
  );

  assert.equal(new Set(TOOL_NAMES).size, TOOL_NAMES.length, 'no duplicate tool names');
  assert.equal(toolList().length, TOOL_NAMES.length);
  assert.equal(TOOL_NAMES.length, 36, 'phase 05 (13) + 09 (1) + 10 (3) + 12 (6) + 14..21');
});

test('the README tool tables agree with the tool list', () => {
  const tokens = readmeToolTokens();
  const missing = TOOL_NAMES.filter((name) => !tokens.includes(name));
  assert.deepEqual(missing, [], `README does not list: ${missing.join(', ')}`);

  // The README used to merge creation and editing into one `group_create/update`
  // row. It now names the tool that exists, and this pins that: there is one tool,
  // and it is group_update.
  assert.equal(TOOL_NAMES.includes('group_create'), false, 'group_create is not a separate tool');
  assert.equal(TOOL_NAMES.includes('group_update'), true);
  assert.ok(tokens.includes('group_update'), 'README names group_update');
  assert.equal(tokens.includes('group_create'), false, 'README does not invent a group_create tool');
});

test('page_click takes ref XOR {x,y}: both and neither are rejected', () => {
  assert.equal(validateArgs('page_click', { ref: 'e1' }).ok, true);
  assert.equal(validateArgs('page_click', { x: 10, y: 20 }).ok, true);
  assert.equal(validateArgs('page_click', { tabId: 3, ref: 'e1', button: 'left' }).ok, true);

  const both = validateArgs('page_click', { ref: 'e1', x: 10, y: 20 });
  assert.equal(both.ok, false);
  assert.match(both.errors.join(' '), /exactly one of/);

  const neither = validateArgs('page_click', {});
  assert.equal(neither.ok, false);

  const halfPoint = validateArgs('page_click', { x: 10 });
  assert.equal(halfPoint.ok, false, 'x without y is not a point');
});

test('page_navigate takes exactly one navigation action', () => {
  assert.equal(validateArgs('page_navigate', { url: 'https://example.com/' }).ok, true);
  assert.equal(validateArgs('page_navigate', { reload: true }).ok, true);
  assert.equal(validateArgs('page_navigate', { url: 'https://example.com/', reload: false }).ok, true, 'false is not an action');
  assert.equal(validateArgs('page_navigate', {}).ok, false);
  assert.equal(validateArgs('page_navigate', { url: 'https://example.com/', reload: true }).ok, false);
});

test('page_drag validates every point, not just the array', () => {
  assert.equal(validateArgs('page_drag', { points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }).ok, true);
  assert.equal(validateArgs('page_drag', { points: [] }).ok, false);
  assert.equal(validateArgs('page_drag', { points: [{ x: 1 }] }).ok, false);
  assert.equal(validateArgs('page_drag', { points: [{ x: 1, y: 2, z: 3 }] }).ok, false);
});

test('no tool has a mode property, and none can drive the overlay or the user\'s controls', () => {
  for (const tool of TOOLS) {
    const keys = collectPropertyKeys(tool.inputSchema);
    assert.equal(keys.has('mode'), false, `${tool.name} must not take mode`);
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"mode"/);
    assert.doesNotMatch(
      tool.name,
      /overlay|pause|resume|grant|confirm|secret/i,
      `${tool.name} must not be able to change how the agent is supervised`,
    );
    // Reading where the cursor is, is not driving it. `page_cursor_position` is
    // read-only and takes no coordinates, so it cannot move anything - the only
    // thing this rule has to keep true is that no tool can *place* the cursor.
    if (/cursor/i.test(tool.name)) {
      assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} may only read the cursor`);
      assert.equal(keys.has('x') || keys.has('y'), false, `${tool.name} must not take coordinates`);
    }
  }
});

test('every schema is serialisable JSON and rejects unknown properties', () => {
  for (const tool of TOOLS) {
    const roundTrip = JSON.parse(JSON.stringify(tool));
    assert.deepEqual(roundTrip, tool, `${tool.name} must survive JSON`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must reject unknown args`);
    for (const required of tool.inputSchema.required ?? []) {
      assert.ok(
        Object.hasOwn(tool.inputSchema.properties ?? {}, required),
        `${tool.name} requires ${required} but does not declare it`,
      );
    }
    assert.equal(typeof tool.title, 'string');
    assert.ok(tool.title.length > 0);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 20);
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
  }
});

test('read tools are marked read-only; actions are not; tabs_close is destructive', () => {
  assert.deepEqual(READ_TOOL_NAMES.slice().sort(), [
    'page_console',
    'page_cursor_position',
    'page_find',
    'page_frames',
    'page_get_text',
    'page_pdf',
    'page_screenshot',
    'page_snapshot',
    'page_wait_for',
    'tabs_list',
    'update_plan',
  ]);
  for (const tool of TOOLS) {
    const expected = READ_TOOL_NAMES.includes(tool.name);
    assert.equal(tool.annotations.readOnlyHint, expected, `${tool.name} readOnlyHint`);
  }
  assert.equal(TOOLS.find((tool) => tool.name === 'tabs_close').annotations.destructiveHint, true);
});

test('unknown tools are rejected with a message that names them', () => {
  const result = validateArgs('warp_tab', {});
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /warp_tab/);
  assert.match(result.errors.join(' '), /tabs_list/);
});

test('the validator enforces the draft-07 subset the schemas use', () => {
  const schema = {
    type: 'object',
    properties: {
      count: { type: 'integer', minimum: 1, maximum: 3 },
      name: { type: 'string', enum: ['left', 'right'] },
      items: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 2 },
    },
    required: ['count'],
    additionalProperties: false,
  };
  assert.deepEqual(validate(schema, { count: 2 }), []);
  assert.match(validate(schema, { count: 9 }).join(' '), /<= 3/);
  assert.match(validate(schema, { count: 2, name: 'middle' }).join(' '), /expected one of/);
  assert.match(validate(schema, { count: 2, items: [] }).join(' '), /at least 1/);
  assert.match(validate(schema, { count: 2, items: [1, 2, 3] }).join(' '), /at most 2/);
  assert.match(validate(schema, { count: 2, extra: true }).join(' '), /unknown property/);
  assert.match(validate(schema, {}).join(' '), /count: required/);
});

test('every inputSchema uses only keywords the validator knows', () => {
  const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'oneOf', 'description']);
  for (const tool of TOOLS) {
    for (const key of Object.keys(tool.inputSchema)) {
      assert.ok(allowed.has(key), `${tool.name}: unexpected top-level schema key "${key}"`);
    }
  }
});

test('schema defaults match the code: page_snapshot walks for 2500 ms', () => {
  const snapshot = TOOLS.find((t) => t.name === 'page_snapshot');
  assert.equal(snapshot.inputSchema.properties.budgetMs.default, 2500);
});

test('update_plan touches only the panel; repeatable setters say they are idempotent', () => {
  const plan = TOOLS.find((t) => t.name === 'update_plan');
  assert.equal(plan.annotations.openWorldHint, false);
  assert.equal(plan.inputSchema.properties.steps.items.properties.title.maxLength, 120);
  for (const name of ['tabs_focus', 'zoom', 'resize_window', 'group_update', 'update_plan']) {
    assert.equal(TOOLS.find((t) => t.name === name).annotations.idempotentHint, true, name);
  }
});
