/*
 * A Copy button on every command block of the setup guide.
 *
 * The guide is read by someone who is about to paste each block into a terminal, so
 * selecting by hand is the step most likely to go wrong: a missed character, or a
 * prompt copied along with the command.
 */
for (const pre of document.querySelectorAll('pre')) {
  const code = pre.querySelector('code');
  if (!code) continue;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.textContent = 'Copy';
  button.setAttribute('aria-label', 'Copy this command');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      // Clipboard refused: select the text so Ctrl+C or Cmd+C still works.
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = 'Press Ctrl+C';
    }
    setTimeout(() => {
      button.textContent = 'Copy';
    }, 1500);
  });
  pre.append(button);
}
