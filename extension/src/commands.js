// Keyboard shortcuts.
//
// Both commands call the SAME functions the panel buttons call. A shortcut with its
// own stop path would be a second way to stop the agent, and the one thing that
// must never be true about a stop button is that there are two of them with
// different behaviour.

export const COMMANDS = {
  'toggle-side-panel': 'open the side panel',
  'stop-agent': 'pause the agent and release the debugger',
};

/**
 * @param {{stop: Function, openPanel: Function, logger?: Function}} deps
 */
export function listen({ stop, openPanel, logger = () => {} }, chromeApi = chrome) {
  chromeApi.commands.onCommand.addListener(async (command) => {
    try {
      if (command === 'stop-agent') {
        await stop();
        logger('command:stop-agent');
      } else if (command === 'toggle-side-panel') {
        await openPanel();
        logger('command:toggle-side-panel');
      } else {
        logger(`command:unknown:${command}`);
      }
    } catch (err) {
      logger(`command:failed:${command}:${String(err?.message ?? err)}`);
    }
  });
}

/** Test/inspection helper: which commands are actually bound, and to what keys. */
export async function describe(chromeApi = chrome) {
  const all = await chromeApi.commands.getAll();
  return all.map((c) => ({ name: c.name, key: c.shortcut ?? null, description: c.description ?? null }));
}
