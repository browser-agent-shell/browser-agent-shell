# Privacy Policy and Terms of Use: Browser Agent Shell

Effective date: 14 December 2026

Browser Agent Shell ("the extension", together with its local daemon "the MCP server") is
published by **Võ Văn Vũ**, an independent developer and the legal representative for this
software ("the developer"). This page explains what the software does with your data and who
decides what happens in your browser.

## 1. Who decides what happens in your browser

Browser Agent Shell is a tool. It does not decide anything on its own.

- Every action in your browser (opening a tab, clicking, typing, scrolling, reading a page,
  taking a screenshot, downloading or uploading a file) is carried out because **an AI agent
  that you chose and connected** called one of Browser Agent Shell's MCP tools, and because
  **you allowed it**: by installing the extension, connecting the agent, choosing the site
  settings in the panel, and leaving the agent running.
- Browser Agent Shell does not choose goals, plan tasks, pick sites or generate instructions.
  It carries out the tool call it receives, within the limits you set, and refuses the calls
  those limits do not allow.
- You stay in control at all times: **Pause** and **Stop** in the panel stop the agent
  immediately; the panel lists every site the agent has used and lets you revoke it; and two
  settings are yours to choose. By default a site is allowed for the session the first time the
  agent uses it, and submit-like actions (send, pay, delete) run without asking. You can switch
  either one so that the panel asks you first.
- Responsibility for what an agent is asked to do, and for the decision to let it act in your
  browser, rests with you and with the provider of the agent you use. The developer of Browser
  Agent Shell is not the operator of your agent and does not see your instructions to it.

## 2. What data the software handles, and where it stays

Browser Agent Shell runs entirely on your computer.

- **No servers, no accounts, no telemetry.** The extension and the MCP server send nothing to
  the developer or to any third party. The extension talks only to the MCP server on your own
  machine (a loopback address, `127.0.0.1`) and to the native messaging host installed with it.
- **Page content** (text, element names, screenshots, PDFs) is read only when an agent calls a
  tool that reads it, and is passed only to that agent through your local MCP connection. What
  the agent and its provider do with that content is governed by their own terms.
- **Things never read or stored:** the values of password, one-time-code and payment fields are
  never read, and the agent is refused when it tries to type into them. Text the agent types is
  never written to any log. Screenshots are never written to any log.
- **Local records:**
  - The extension keeps an action log, your site grants and your policy settings in Chrome's
    extension storage on this device.
  - The MCP server writes an audit log to `~/.browser-agent-shell/audit.jsonl`: the tool name,
    the outcome, the time taken and a hash of the arguments. It does not store page content or
    typed text.
  - A pairing secret, used to make sure only your extension talks to your MCP server, is kept
    on your device.
- **Deleting your data:** removing the extension deletes its storage. Delete the
  `~/.browser-agent-shell` folder to remove the audit log and the local MCP server's files.

## 3. Browser permissions and why they are needed

| Permission | Why |
| --- | --- |
| `debugger` | To send trusted mouse and keyboard input and read pages, the way the agent's tools require. Chrome shows a "started debugging this browser" bar while it is attached. |
| `tabs`, `tabGroups` | To list tabs, open the agent's own tabs and keep them in a visible group. |
| `scripting`, `<all_urls>` | To read pages and draw the agent's cursor and frame. A small script that draws the frame loads on every page but stays hidden and inactive unless that tab is the agent's; it reads nothing and sends nothing. Tools act only on sites allowed under your site settings. |
| `storage` | To keep the log, grants and settings on this device. |
| `nativeMessaging` | To find and start the local MCP server. |
| `sidePanel`, `contextMenus`, `notifications`, `alarms`, `webNavigation`, `activeTab` | For the panel, its controls and keeping the connection alive. |

## 4. Your responsibilities

- Use Browser Agent Shell only on accounts, sites and data you are allowed to use, and in line
  with the terms of those sites.
- Review what your agent does. Use Pause or Stop whenever something looks wrong.
- Do not use the software to break the law, to access systems without permission, or to harm
  others.

## 5. No warranty and limitation of liability

Browser Agent Shell is provided "as is", without warranty of any kind. AI agents can make
mistakes, and websites can change without notice. To the extent permitted by law, the developer
is not liable for any loss or damage arising from actions an agent carried out in your browser
through Browser Agent Shell, including actions you allowed but did not intend.

## 6. Changes and contact

This policy may be updated with new versions of the software; the effective date above changes
when it does. Questions, privacy requests and reports: email
<mailto:vuvo.dev.work@gmail.com>, or open an issue at
<https://github.com/browser-agent-shell/browser-agent-shell/issues>.

Legal representative: Võ Văn Vũ, independent developer of Browser Agent Shell
(vuvo.dev.work@gmail.com).
