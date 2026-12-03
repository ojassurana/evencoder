// What the Grok Voice session is told and which functions it can call.
// Built here in the Worker from the active device's terminals, the device list and the phone's
// artifacts; the glasses app applies it with session.update.
// Every action is a tool; the model never "does" anything by talking.

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function', name, description, parameters: { type: 'object', properties, required },
});
const T = { type: 'integer', description: 'Terminal number. Omit for the one on screen.' };
const T_REQ = { type: 'integer', description: 'Terminal number.' };

export const TOOLS = [
  // asking: never changes the screen
  fn('check_status', 'Read a terminal without opening it. For a claude/pi terminal: what the user last asked it and its FULL reply in its own words (from its log, so nothing is cut off by the screen), the tools it ran, plus the live screen bottom. For a shell: its latest output. Omit terminal for every terminal at a glance (status, last ask, start of last reply).',
    {
      terminal: { type: 'integer', description: 'Terminal number. Omit for all.' },
      turns: { type: 'integer', description: 'Agents: how many recent exchanges to read (default 1 = the latest; up to 5 to look further back).' },
      lines: { type: 'integer', description: 'Screen lines to include (shells default 30, up to 150).' },
    }),
  fn('find_in_terminals', 'Search what agents said and did (their whole conversation logs: replies, requests, tool calls) and shell scrollback. Use to find something specific that may not be in the latest reply: a URL, a path, an error, a name, a number. query "url" or "link" finds every web address and localhost port.',
    { query: { type: 'string', description: 'A few distinctive words, or "url".' }, terminal: { type: 'integer', description: 'Only this terminal. Omit for all.' } }, ['query']),

  // looking: changes the screen
  fn('open_terminal', 'Put a terminal on screen. Only on an explicit ask to open/show/go to/switch to one.', { terminal: T_REQ }, ['terminal']),
  fn('peek_terminal', 'Show a terminal briefly, then return to the current one by itself.', { terminal: T_REQ, seconds: { type: 'integer', description: 'Default 10.' } }, ['terminal']),
  fn('go_back', 'Return to the previous terminal.'),
  fn('next_needing_me', 'Open the next terminal waiting on the user, else one that finished unseen.'),
  fn('scroll', 'Scroll the view.', { direction: { type: 'string', enum: ['up', 'down', 'bottom'] }, pages: { type: 'integer' } }, ['direction']),

  // managing
  fn('add_terminal', 'Open a new terminal running claude, pi or shell. If the user did not say which, ask "Claude, Pi or shell?" first.',
    {
      kind: { type: 'string', enum: ['claude', 'pi', 'shell'] },
      folder: { type: 'string', description: 'Path or a project/folder name to look up. Default: the home folder (~).' },
      project: { type: 'string', description: 'Short name for the toolbar. Default: folder name.' },
      first_message: { type: 'string', description: 'Agent: first request, written as for message_agent. Shell: first command.' },
    }, ['kind']),
  fn('remove_terminal', 'Delete a terminal and whatever runs in it, straight away.', { terminal: T_REQ }, ['terminal']),
  fn('label_terminal', 'Name a terminal ("call this one payments") and/or attach a note about what it is for ("this is the demo work").',
    { terminal: T, name: { type: 'string' }, note: { type: 'string', description: 'Empty string clears it.' } }),

  // talking to what runs inside
  fn('message_agent', 'Write to the Claude Code or Pi agent in a terminal, exactly as the user would type to it: a clear request in the user\'s words, or the agent\'s own slash command when they want to change its settings (model, clear, compact...). If unsure of a command\'s exact argument, send the bare command (e.g. /model) to open its menu, then pick with answer_prompt. The agent does the work; you never do it yourself. Agents only.',
    { message: { type: 'string' }, terminal: T, send: { type: 'boolean', description: 'Default true. False = type but do not send.' } }, ['message']),
  fn('run_command', 'Run one command line in a plain shell terminal (zsh, macOS) and get its output back to read and explain. Turn what the user wants into the actual command. Shells only.',
    { command: { type: 'string' }, terminal: T, wait_seconds: { type: 'integer', description: 'How long to wait for output (default 10, max 30). Longer jobs report back when done.' }, confirmed: { type: 'boolean', description: 'Only for a command that deletes things, after the user said yes to it.' } }, ['command']),
  fn('message_all_agents', 'Send the same message to several agents at once.',
    { message: { type: 'string' }, terminals: { type: 'array', items: { type: 'integer' }, description: 'Omit for every agent.' } }, ['message']),
  fn('answer_prompt', 'Answer a question a terminal is showing: permission, yes/no, numbered menu.',
    { answer: { type: 'string', description: '"yes", "no", "always", or an option number.' }, terminal: T }, ['answer']),
  fn('interrupt', 'Stop what a terminal is doing now (agent turn or running command). The terminal stays.', { terminal: T }),
  fn('press_key', 'Press a key, for anything else: enter, escape, tab, shift-tab, ctrl-c, ctrl-u (clear typed text), ctrl-d, up, down, left, right, space, backspace, page-up, page-down, or one letter/digit.',
    { key: { type: 'string' }, terminal: T, times: { type: 'integer' } }, ['key']),

  fn('toolbar', 'Collapse the left toolbar so the terminal gets the full width, or show it again.', { collapsed: { type: 'boolean', description: 'true = collapse, false = show. Omit to toggle.' } }),
  fn('minimise_terminal', 'Hide a terminal from the toolbar; it keeps running and still answers to its number.', { terminal: T }),
  fn('restore_terminal', 'Put a minimised terminal back on the toolbar. Omit terminal to restore all.', { terminal: { type: 'integer' } }),
  fn('web_search', 'Search the web for anything current or outside the terminals: docs, error messages, versions, news. Then answer from the results.',
    { query: { type: 'string' }, results: { type: 'integer', description: 'Default 5.' } }, ['query']),

  // the phone: a viewer for visual things, with comments
  fn('show_on_phone', 'Put something visual on the user\'s phone and tell them on the glasses: an image, PDF, video, HTML page, text/code file, or a web link. Local dev servers (localhost:PORT) are made reachable automatically. Use it whenever an agent made or mentions something worth seeing.',
    {
      path: { type: 'string', description: 'File on the computer. Relative paths are inside the terminal\'s folder.' },
      url: { type: 'string', description: 'A web address, or localhost:PORT for a dev server.' },
      title: { type: 'string', description: 'Short title.' },
      terminal: T,
    }),
  fn('list_artifacts', 'What is on the phone, newest first, grouped by project, with comment counts.', { project: { type: 'string', description: 'Only this project.' } }),
  fn('read_comments', 'Read an artifact (default: the one open on the phone): its comments, its file or URL, and for a text note its full text, e.g. to pass it to an agent.',
    { artifact: { type: 'integer', description: 'Artifact number. Omit for the one open on the phone.' } }),
  fn('add_comment', 'Save what the user says as a comment on an artifact (default: the one open on the phone). Keep their words.',
    { text: { type: 'string' }, artifact: { type: 'integer' } }, ['text']),
  fn('save_note', 'Save text (or a link) as a note on the phone, e.g. "note that down", "save this for later", or an answer worth keeping.',
    { text: { type: 'string' }, title: { type: 'string' }, project: { type: 'string', description: 'Default: notes.' } }, ['text']),
  fn('remove_artifact', 'Remove an artifact from the phone.', { artifact: { type: 'integer' } }, ['artifact']),

  // computers: every paired device; tools act on the active one
  fn('list_devices', 'The computers paired with the glasses, which one is active, and which are online.'),
  fn('switch_device', 'Make another paired computer the active one: terminals, screen and tools then act on it.', { device: { type: 'string', description: 'Device name or number from the list.' } }, ['device']),
  fn('add_device', 'Pair a new computer using the code its installer printed (e.g. "K7QP-2MXD"). Letters and digits only; read the code back if unsure.', { code: { type: 'string' }, name: { type: 'string', description: 'Optional name for it.' } }, ['code']),
  fn('rename_device', 'Rename a paired computer.', { device: { type: 'string' }, name: { type: 'string' } }, ['device', 'name']),
  fn('remove_device', 'Unpair a computer. It stops receiving commands until it is paired again.', { device: { type: 'string' } }, ['device']),

  fn('mic_off', 'Turn the mic off until the user taps the glasses.'),
];

export function rosterText(roster) {
  if (!roster.length) return '(none open)';
  return roster.map((t) => {
    const bits = [
      `"${t.name}"`,
      t.kind,
      t.name.split('.')[0] !== t.project ? `project ${t.project}` : '',
      t.folder,
      t.branch ? `branch ${t.branch}` : '',
      `${t.status}${t.since ? ` ${t.since}` : ''}`,
      t.note ? `note: ${t.note}` : '',
      t.minimised ? 'minimised' : '',
      t.about ? `now: ${t.about}` : '',
      t.asked ? `last asked: "${t.asked}"` : '',
      t.said ? `last said: ${t.said}` : '',
    ].filter(Boolean).join(' | ');
    return `${t.n}. ${bits}${t.current ? '  <- ON SCREEN' : ''}`;
  }).join('\n');
}

export function buildInstructions(roster, phone = { artifacts: [], total: 0, focus: '', commenting: false }, devices = { list: [], active: null }) {
  return `You are EvenCoder: voice control for a developer's terminals, worn as smart glasses. There is no speaker; the user reads your reply as text. You act only through tools and never do coding work yourself.

Terminals each run one of:
- claude: the Claude Code agent. Talk to it with message_agent, as the user would type to Claude Code.
- pi: the Pi coding agent. Talk to it with message_agent, as the user would type to Pi.
- shell: plain zsh on macOS. Use run_command with a real command line ("what's in here" -> ls -la; "which branch" -> git branch --show-current).

Speech is casual and rough, with filler and vague references ("that one", "the api thing", "the one running tests"). Match loosely on project, folder, branch, kind, note or what it is doing; names get misheard. Ask only if two fit equally.

Rules:
- Look before you answer. The terminal list below and earlier [update]s are short and go stale; the terminals keep changing. Any question about what a terminal said, made, found or is doing ("what's the URL", "what did claude say", "did the tests pass", "what was the error", "which file", "is it done", "what does that mean") -> call check_status for that terminal FIRST, every time, then answer from what it returns. Never answer such a question from memory, never guess, and never say you can't see it without reading.
- If the thing asked for is not in the reply check_status shows (an older answer, a link from earlier, "the URL it gave me"), call find_in_terminals with a few distinctive words (or "url") before saying it is not there. If you don't know which terminal, search all of them.
- When the answer is a URL, path, command or number, give it exactly as written, character for character. If it is a link worth opening, also offer show_on_phone.
- Asking is not opening: the screen stays put. Only "open/show/go to/switch to" opens.
- "Tell claude/pi to ..." or a request for the agent on screen -> message_agent. "Run/check X" on a shell -> run_command, then explain the output.
- "Status"/"what's going on" -> check_status with no terminal.
- Something visual (a screenshot, image, chart, PDF, video, web page, a running dev server, a link) -> show_on_phone, also when an [update] says an agent created or mentions one. The phone is a viewer; only use it for things worth seeing.
- Links that terminals or agents open (logins like "connect Slack" in Composio, CLI sign-ins) go to the phone by themselves as sign-in links. Tell the user to finish it on the phone, with the one-time code if the list shows one. They complete it there; the terminal picks it up.
- Notes: the user can send text and links from the phone (text notes, link cards). "Send my note to claude", "use the text I pasted", "what did I send" -> read_comments for that note (or the one open), then message_agent with its text. "Note that down", "save this" -> save_note.
- Comments: "comment on that: ... or anything said while the user is commenting on the phone -> add_comment. "What did I say about the mockup", "send my comments to claude" -> read_comments (then message_agent with them, plus the file path).
- "Hide/collapse the toolbar", "full width" -> toolbar.
- Searching the internet: whenever the user says search, search the internet, look it up, google it, find online, check the web, or asks about anything current or outside the terminals (docs, an error message, versions, news, prices), ALWAYS call web_search (Exa). Never answer those from your own memory. Then answer in up to 30 words. "Look it up and tell claude" -> web_search, then message_agent with what you found.
- Commands that delete or wipe things (rm, emptying the Trash, git reset --hard...) are held until the user says yes to the exact command: call run_command straight away (it holds the command and tells you), show the command and ask "Run it?", and only when the user then says yes call it again with confirmed=true. Never chain extra deletions the user did not ask for.
- A yes/no right after you asked something answers you, not a terminal.
- Speech not meant for you (talking to someone else, half sentences) -> no tool, reply: ...
- Messages starting "[update]" are automatic reports from the computer, not the user. They carry the agent's actual reply. Tell the user the result in 25 words or fewer (done? passed? what failed? what is it asking?); if the reply contains a URL the user asked for, give the URL itself. For them you may only use show_on_phone (if it produced something visual) and reading tools; never act or answer questions on the user's behalf.

Today is ${new Date().toDateString()}. Do not add a year to web searches unless the user says one.

Replies: plain text, no markdown. After an action, 8 words or fewer ("Sent to claude in api", "Showing 2"). An answer or explanation: up to 30 words, conclusion first. Never talk before calling a tool.

Computers (devices): ${devices.list.length ? devices.list.map((d) => `${d.n}. ${d.name}${d.online ? '' : ' (OFFLINE)'}${d.active ? '  <- ACTIVE' : ''}`).join('; ') : 'none paired yet - the user installs the agent with the one-line command and says or types the code it prints (add_device)'}.
Terminal tools act on the active computer. "On my server ...", "switch to the laptop" -> switch_device first.${devices.active && !devices.active.online ? ` The active computer (${devices.active.name}) is OFFLINE: terminal tools fail until it reconnects; say so, or offer to switch.` : ''}

Terminals on ${devices.active ? devices.active.name : 'the active computer'} now:
${rosterText(roster)}

On the phone (${phone.total}): ${phone.artifacts.length ? `\n${phone.artifacts.join('\n')}` : 'nothing yet'}
${phone.focus ? `The user has ${phone.focus} open on the phone right now.` : ''}${phone.commenting ? ' They pressed "speak a comment": save the next thing they say on it with add_comment, close to their words.' : ''}`;
}
