// Render docs/privacy-policy.md into extension/src/privacy.html, the page the panel
// links to. The markdown is the one source; the page is generated and committed
// (the extension loads files from extension/ only). tests/unit/privacy.test.mjs fails
// when the two drift.
//
//   node scripts/build-privacy.mjs          write the page
//   renderPrivacyPage(markdown)             the page as a string, for the test
//
// Handles the markdown the policy uses: headings, paragraphs, bullet lists (one level
// of nesting), tables, **bold**, `code` and <links>.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE = path.join(ROOT, 'docs/privacy-policy.md');
export const TARGET = path.join(ROOT, 'extension/src/privacy.html');

const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function inline(text) {
  const links = [];
  let out = text.replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, (_, url) => {
    links.push(url);
    return `\u0000${links.length - 1}\u0000`;
  });
  out = escape(out)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/"([^"]*)"/g, '“$1”');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => {
    const url = escape(links[Number(i)]);
    const label = url.replace(/^mailto:/, '');
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
}

function renderBody(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const cells = (row) => row.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const [head, , ...body] = rows;
      html.push('<table>');
      html.push(`<thead><tr>${cells(head).map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>`);
      html.push(`<tbody>${body.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`);
      html.push('</table>');
      continue;
    }
    if (/^\s*- /.test(line)) {
      // Items with continuation lines; a deeper indent opens a nested list.
      const items = [];
      while (i < lines.length && (/^\s*- /.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const item = /^(\s*)- (.*)$/.exec(lines[i]);
        if (item) items.push({ depth: item[1].length >= 2 ? 1 : 0, text: item[2] });
        else items[items.length - 1].text += ` ${lines[i].trim()}`;
        i += 1;
      }
      html.push('<ul>');
      let open = false;
      items.forEach((item, n) => {
        const next = items[n + 1];
        if (item.depth === 0) {
          html.push(`<li>${inline(item.text)}${next?.depth === 1 ? '<ul>' : '</li>'}`);
          open = next?.depth === 1;
        } else {
          html.push(`<li>${inline(item.text)}</li>`);
          if (!next || next.depth === 0) {
            html.push('</ul></li>');
            open = false;
          }
        }
      });
      if (open) html.push('</ul></li>');
      html.push('</ul>');
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||\s*- )/.test(lines[i])) para.push(lines[i++].trim());
    html.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return html.join('\n    ');
}

export function renderPrivacyPage(markdown) {
  return `<!doctype html>
<!-- Generated from docs/privacy-policy.md by scripts/build-privacy.mjs. Edit the markdown, then run it. -->
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Privacy Policy and Terms of Use: Browser Agent Shell</title>
    <link rel="stylesheet" href="panel.css" />
    <link rel="stylesheet" href="setup.css" />
  </head>
  <body class="doc privacy">
    ${renderBody(markdown)}
  </body>
</html>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(TARGET, renderPrivacyPage(fs.readFileSync(SOURCE, 'utf8')));
  console.log(`wrote ${path.relative(ROOT, TARGET)}`);
}
