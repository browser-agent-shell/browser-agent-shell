// Resolve the paths an upload names before the extension checks them.
//
// The deny list lives in the extension (extension/src/files.js), which cannot touch
// the disk, so it only ever saw the string it was given. A symlink at
// ~/Downloads/notes.txt pointing at ~/.ssh/id_rsa passed every check and attached the
// key. The daemon runs on the same machine as Chrome, so it resolves each path to the
// file Chrome will actually read and sends that; the one deny list then judges the
// real file.

import fs from 'node:fs/promises';

/** Tools whose `paths` are read from the person's disk by the page. */
export const PATH_TOOLS = new Set(['page_upload', 'page_drop_files']);

/**
 * Return args with every path replaced by its real path, or a refusal.
 * @returns {Promise<{ok: true, args: object} | {ok: false, code: string, message: string}>}
 */
export async function resolveUploadPaths(tool, args) {
  if (!PATH_TOOLS.has(tool) || !Array.isArray(args?.paths)) return { ok: true, args };
  const resolved = [];
  for (const one of args.paths) {
    try {
      resolved.push(await fs.realpath(one));
    } catch (err) {
      return {
        ok: false,
        code: 'BAD_ARGS',
        message: `${tool}: cannot read ${JSON.stringify(one)} (${err?.code ?? 'error'}); give the absolute path of an existing file.`,
      };
    }
  }
  return { ok: true, args: { ...args, paths: resolved } };
}
