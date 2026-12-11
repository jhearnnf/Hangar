'use strict';

/* global Terminal, FitAddon, WebglAddon, SearchAddon, WebLinksAddon, Unicode11Addon, Classify, ProjectName, Agents, PathLinks */

const api = window.hangar;
const runningServers = new Set();
// Before the workspace, which tells it when a notes page is swapped in.
window.noteLinks = window.attachNoteLinks(document.getElementById('notebody'), api);
const projectWorkspace = window.createProjectWorkspace(api, (runtime) => {
  if (runtime.running) runningServers.add(runtime.projectPath);
  else runningServers.delete(runtime.projectPath);
  paintProjectRow(runtime.projectPath);
});
const $ = (id) => document.getElementById(id);

const sidebar = $('sidebar');
const projectlist = $('projectlist');
const tabbar = $('tabbar');
const tablist = $('tablist');
const panes = $('panes');
const emptyState = $('empty');
const findBar = $('find');
const findInput = $('findinput');

const tabs = new Map();
let order = [];          // tab ids, in creation order
let activeId = null;
let selectedProject = null;
let projects = [];
let projectsRoot = '';   // the folder new projects are created in
let ignoredNames = [];   // folder names the sidebar never lists

// Every terminal dies with the window, so a project restored open would only
// ever be an empty list. Launch collapsed and let opening a terminal expand it.
let expanded = new Set();
let sidebarOpen = localStorage.getItem('sidebarOpen') !== '0';
let zen = false;
let fontSize = Number(localStorage.getItem('fontSize')) || 14;

/**
 * Which agent the + button opens, out of the table in agents.js.
 *
 * Set from the saved settings during boot, and again whenever Settings saves,
 * so every place that names it — the sidebar foot, the row tooltips, the
 * right-click menu, the process panel — is painted from this one value rather
 * than having the word written into the markup.
 */
let agent = Agents.get(Agents.DEFAULT);

function setAgent(id) {
  agent = Agents.get(id);
  $('agenttoggle').setAttribute('aria-checked', String(agent.id === 'codex'));
  $('footagent').textContent = agent.label;
  $('procsagent').textContent = agent.label;
  $('projectmenu').setAttribute('aria-label', 'Recent Claude and Codex sessions');
}

// Silence for this long means a terminal has finished whatever it was doing —
// which is now decided in the main process, since the phone has to agree with
// this window about it. Named here because the backup countdown below is
// explained in terms of it.
const IDLE_MS = 3000;

// Pause the pty once this many bytes are queued but unpainted, resume when the
// backlog drains, so a burst of output can never overrun the buffer.
const HIGH_WATER = 250_000;
const LOW_WATER = 25_000;

const THEME = {
  background: '#12141a',
  foreground: '#c9d1d9',
  cursor: '#4d9cf6',
  cursorAccent: '#12141a',
  selectionBackground: '#2d4b6e',
  black: '#12141a',
  red: '#f47067',
  green: '#57ab5a',
  yellow: '#c69026',
  blue: '#539bf5',
  magenta: '#b083f0',
  cyan: '#39c5cf',
  white: '#adbac7',
  brightBlack: '#545d68',
  brightRed: '#ff938a',
  brightGreen: '#6bc46d',
  brightYellow: '#daaa3f',
  brightBlue: '#6cb6ff',
  brightMagenta: '#dcbdfb',
  brightCyan: '#56d4dd',
  brightWhite: '#e6edf3',
};

// ------------------------------------------------------------------ chrome

function syncChrome() {
  sidebar.hidden = zen || !sidebarOpen;
  // The sidebar already lists every terminal, so showing the tab strip at the
  // same time would just say it twice.
  tabbar.hidden = zen || sidebarOpen;
  requestAnimationFrame(() => refit(tabs.get(activeId)));
}

function toggleSidebar() {
  zen = false;
  sidebarOpen = !sidebarOpen;
  localStorage.setItem('sidebarOpen', sidebarOpen ? '1' : '0');
  syncChrome();
}

function updateEmpty() {
  emptyState.hidden = Boolean(activeId);
  $('emptytitle').textContent = selectedProject ? 'no terminals open' : 'Choose a project';
  $('emptyhint').textContent = selectedProject
    ? 'Double-click the project or press + to open a terminal.'
    : 'Select a project to view its notes, startup scripts and terminals.';
}

function selectProject(project) {
  const before = selectedProject?.path;
  selectedProject = project;
  const first = terminalsIn(project.path)[0];
  if (first) {
    activate(first.id, before);
    return;
  }
  const previous = tabs.get(activeId);
  if (previous) previous.term.blur();
  activeId = null;
  projectWorkspace.show(project);
  for (const tab of tabs.values()) {
    tab.pane.hidden = true;
    paint(tab);
  }
  for (const projectPath of projectRows.keys()) paintProjectRow(projectPath);
  updateEmpty();
}

// ----------------------------------------------------------------- sidebar

function toggleProject(projectPath) {
  if (expanded.has(projectPath)) expanded.delete(projectPath);
  else expanded.add(projectPath);
  renderSidebar();
}

function terminalsIn(projectPath) {
  return order.map((id) => tabs.get(id)).filter((t) => t && t.projectPath === projectPath);
}

// Work moves through these in order, so a project wearing the earliest stage
// any of its terminals is in means the colour always reports the least
// finished thing under it — red until nothing is planning, green only when
// everything is done.
const STAGES = ['planning', 'implementing', 'testing', 'ready'];

const projectRows = new Map();   // project path -> its row element

/** Colour a project's name after its most unfinished terminal. */
function paintProjectRow(projectPath) {
  const row = projectRows.get(projectPath);
  if (!row) return;
  const states = terminalsIn(projectPath).map((t) => t.state);
  const stage = STAGES.find((s) => states.includes(s));
  const sync = syncIcon(projectPath);
  // No terminals, no claim to make: the name stays the default grey.
  row.className = 'project-row'
    + (selectedProject?.path === projectPath ? ' selected' : '')
    + (stage ? ' state-' + stage : '')
    + (sync ? ' backup-' + sync : '');

  const badge = row.querySelector('.bsync');
  row.querySelector('.server-running').hidden = !runningServers.has(projectPath);
  // Rebuilding the icon costs more than the class swap above, and this runs on
  // every line a terminal prints, so the markup is only touched on a change.
  if (badge.dataset.icon !== (sync || '')) {
    badge.dataset.icon = sync || '';
    badge.innerHTML = sync ? SYNC_ICONS[sync] : '';
  }
  badge.title = sync ? BACKUP_LABELS[sync] : '';
}

function paintProject(projectPath) {
  const states = terminalsIn(projectPath).map((t) => t.state);
  scheduleBackup(projectPath, STAGES.find((s) => states.includes(s)));
  paintProjectRow(projectPath);
}

// ------------------------------------------------- recent agent sessions

/**
 * Right-clicking a project lists the sessions it has had, so one can be picked
 * up where it was left.
 *
 * These are not Hangar's terminals — Hangar's are the rows under the twisty,
 * and they are all still running. These are the agent's own, read out of the
 * files it keeps in its own home folder, and nearly every one of them is a
 * conversation that has already ended. Picking one resumes it in a fresh
 * terminal here, with a command built on the side of the bridge where the
 * session id was checked.
 */

const projectMenu = $('projectmenu');
const projectMenuNew = $('projectmenunew');
const projectMenuHead = $('projectmenuhead');
const projectMenuList = $('projectmenulist');
const projectOpen = $('projectopen');
const projectRename = $('projectrename');
const projectDelete = $('projectdelete');

// Which project the open menu is about. The rename and the delete are fixed
// pieces of the menu rather than rows built per open, so they have to be told.
let menuProject = null;

// Bumped on every open and every close, so a read that comes back after the
// menu was dismissed — or reopened on a different project — knows to say
// nothing rather than draw a list nobody asked for any more.
let menuToken = 0;

function menuOpen() {
  return !projectMenu.hidden;
}

function closeProjectMenu() {
  menuToken++;
  menuProject = null;
  if (projectMenu.hidden) return;
  projectMenu.hidden = true;
  projectMenuNew.textContent = '';
  projectMenuList.textContent = '';
}

/** How long ago, at the granularity someone actually thinks in. */
function ago(at) {
  const secs = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (secs < 90) return 'just now';

  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;

  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;

  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function menuRow(project, row) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'pmenu-item' + (row.live ? ' live' : '');
  item.setAttribute('role', 'menuitem');
  item.innerHTML = '<span class="pmenu-label"></span>'
    + '<span class="pmenu-agent"></span>'
    + (row.live ? '<span class="pmenu-live">live</span>' : '<span class="pmenu-when"></span>');
  item.querySelector('.pmenu-label').textContent = row.label;
  const source = Agents.get(row.agentId);
  const badge = item.querySelector('.pmenu-agent');
  badge.textContent = source.id === 'claude' ? 'Claude' : source.name;
  badge.classList.add(source.id);

  // A running session is listed and not offered. `disabled` would have been the
  // obvious way to say so and is the wrong one: a disabled button takes no
  // mouse events, so it could not carry the tooltip that explains itself.
  if (row.live) {
    item.setAttribute('aria-disabled', 'true');
    item.tabIndex = -1;
    item.title = `${source.name}: ${row.label}\n\nThis one is open now. Resuming it again would put two`
      + ` of them on the same conversation, so it has to be closed first.`;
    return item;
  }

  item.querySelector('.pmenu-when').textContent = ago(row.at);
  item.title = `${source.name}: ${row.label}\n\n${new Date(row.at).toLocaleString()}\n${row.command}`;
  item.addEventListener('click', () => {
    closeProjectMenu();
    newTerminal(project, row.command);
  });
  return item;
}

/**
 * One row for each agent in the table, and one for a shell with nothing in it.
 *
 * The double-click and the + button only ever open whichever agent Settings
 * names, and swapping that to open the other one once is a trip through
 * Settings and back. This is the menu's answer: every agent is listed here
 * whatever the setting says, with the current one marked so the row that
 * matches the double-click is not a surprise.
 *
 * @param {{path: string, name: string}} project
 * @param {{label: string, command: string|null}} choice — an agent row, or
 *   `{label: 'plain shell', command: null}` for the shell alone.
 */
function newRow(project, choice) {
  const current = choice.command === agent.command;
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'pmenu-item';
  item.setAttribute('role', 'menuitem');
  item.innerHTML = '<span class="pmenu-label"></span>'
    + (current ? '<span class="pmenu-when">default</span>' : '');
  item.querySelector('.pmenu-label').textContent = choice.command
    ? `New ${choice.label} terminal`
    : 'New plain shell';
  item.title = `${project.path}\n\n`
    + (choice.command
      ? `Opens a terminal here and runs ${choice.command} in it.`
      : 'Opens a terminal here and runs nothing in it.')
    + (current ? '\nThe same as double-clicking the project.' : '');
  item.addEventListener('click', () => {
    closeProjectMenu();
    newTerminal(project, choice.command);
  });
  return item;
}

/** Put the menu at the pointer, and inside the window wherever the pointer was. */
function placeMenu(x, y) {
  const gap = 8;
  const box = projectMenu.getBoundingClientRect();
  const left = Math.max(gap, Math.min(x, window.innerWidth - box.width - gap));
  // Below the pointer normally, above it near the bottom of the screen — which
  // is where the menu opens most often, since that is where a long project list
  // reaches.
  const below = y + box.height + gap <= window.innerHeight;
  const top = below ? y : Math.max(gap, y - box.height);

  projectMenu.style.left = `${left}px`;
  projectMenu.style.top = `${top}px`;
}

async function openProjectMenu(project, x, y) {
  closeProjectMenu();
  const token = menuToken;

  let rows;
  try {
    rows = await api.recentSessions(project.path);
  } catch (err) {
    console.error('Hangar: could not read agent history', err);
    rows = [];
  }
  if (token !== menuToken) return;

  menuProject = project;
  projectMenuNew.textContent = '';
  for (const id of Agents.IDS) projectMenuNew.appendChild(newRow(project, Agents.get(id)));
  projectMenuNew.appendChild(newRow(project, { label: 'plain shell', command: null }));

  projectMenuHead.textContent = `Recent sessions — ${project.name}`;
  projectMenuList.textContent = '';
  paintOpenItem(project);
  paintRenameItem(project);
  paintDeleteItem(project);

  if (!rows.length) {
    const none = document.createElement('div');
    none.className = 'pmenu-empty';
    none.textContent = 'Nothing to resume here yet.';
    projectMenuList.appendChild(none);
  }
  for (const row of rows) projectMenuList.appendChild(menuRow(project, row));

  // Shown before it is placed, because it cannot be measured while it is
  // hidden. Both happen inside one task, so nothing is painted at the old
  // position in between.
  projectMenu.hidden = false;
  placeMenu(x, y);
}

// Anything that moves what the menu is pointing at, or takes attention away
// from it, closes it. Capture phase on the mousedown so a click aimed at
// something else does not also have to be a click that dismisses.
document.addEventListener('mousedown', (e) => {
  if (menuOpen() && !projectMenu.contains(e.target)) closeProjectMenu();
}, true);
window.addEventListener('blur', closeProjectMenu);
window.addEventListener('resize', closeProjectMenu);
projectlist.addEventListener('scroll', closeProjectMenu);

// Windows opens folders in File Explorer, macOS in Finder, and the rest in
// whatever the desktop has — so the tooltip names the one this machine will
// actually put on screen, the same way the delete names its own wastebasket.
const FILER = api.platform === 'win32' ? 'File Explorer'
  : api.platform === 'darwin' ? 'Finder'
  : 'your file manager';

/**
 * Point the "open folder" item at this project.
 *
 * Never refused the way the rename and the delete are: looking at a folder
 * cannot fail because a terminal is sitting in it, and it is the one thing
 * still worth offering while the project is busy.
 */
function paintOpenItem(project) {
  projectOpen.title = `${project.path}

Opens it in ${FILER}.`;
}

projectOpen.addEventListener('click', () => {
  const project = menuProject;
  closeProjectMenu();
  // Nothing comes back to check: the folder is one the sidebar has just
  // listed, so the only way this misses is the folder going away in the second
  // between the right-click and the click, and the watcher takes the row with
  // it when that happens.
  if (project) api.reveal(project.path);
});

/**
 * Offer the rename, or say why it is not being offered.
 *
 * Refused while a terminal is open in the folder for a blunter reason than the
 * delete's: on Windows the rename of a directory a live shell is sitting in
 * simply fails, and everything Hangar knows about that terminal — its project,
 * its backup countdown — is remembered by the path that would have moved.
 */
function paintRenameItem(project) {
  const open = terminalsIn(project.path).length;
  const label = projectRename.querySelector('.pmenu-label');

  if (open) {
    projectRename.setAttribute('aria-disabled', 'true');
    projectRename.tabIndex = -1;
    label.textContent = 'Rename project…';
    projectRename.title = open === 1
      ? `${project.name}

A terminal is still open here. Close it first.`
      : `${project.name}

${open} terminals are still open here. Close them first.`;
    return;
  }

  projectRename.removeAttribute('aria-disabled');
  projectRename.tabIndex = 0;
  label.textContent = `Rename ${project.name}…`;
  projectRename.title = `${project.path}

Renames the folder on disk.`;
}

projectRename.addEventListener('click', () => {
  if (projectRename.getAttribute('aria-disabled') === 'true') return;
  const project = menuProject;
  closeProjectMenu();
  if (project) openRenameProject(project);
});

/**
 * Offer the delete, or say why it is not being offered.
 *
 * A terminal open in the folder is the one refusal worth showing rather than
 * finding out about after typing the word: on Windows a live shell holds its
 * own directory open, so the delete would fail part-way through and leave a
 * project half gone. Greyed with the reason in the tooltip, the same way a
 * session that is already running is listed and not offered.
 */
function paintDeleteItem(project) {
  const open = terminalsIn(project.path).length;
  const label = projectDelete.querySelector('.pmenu-label');

  if (open) {
    projectDelete.setAttribute('aria-disabled', 'true');
    projectDelete.tabIndex = -1;
    label.textContent = 'Delete project…';
    projectDelete.title = open === 1
      ? `${project.name}

A terminal is still open here. Close it first.`
      : `${project.name}

${open} terminals are still open here. Close them first.`;
    return;
  }

  projectDelete.removeAttribute('aria-disabled');
  projectDelete.tabIndex = 0;
  label.textContent = `Delete ${project.name}…`;
  projectDelete.title = `${project.path}

Moves the whole folder to the ${BIN}.`;
}

projectDelete.addEventListener('click', () => {
  if (projectDelete.getAttribute('aria-disabled') === 'true') return;
  const project = menuProject;
  closeProjectMenu();
  if (project) openDeleteProject(project);
});

// ----------------------------------------------------------------- backups

// A project turns green after IDLE_MS, which is short enough to happen many
// times inside one task — between tool calls, or while claude waits on a
// permission prompt. Copying the folder then would catch it half written, so a
// backup wants a much longer unbroken quiet spell before it believes the work
// is actually over.
const BACKUP_QUIET_MS = 60_000;

// How long to leave a failed backup before its one retry.
const BACKUP_RETRY_MS = 120_000;

const backupTimers = new Map();   // project path -> countdown to its backup
const backupState = new Map();    // project path -> pending | running | done | failed
const backupDirty = new Set();    // projects written to since their last backup
const retried = new Set();        // projects whose one retry has been spent

// The badges Dropbox itself puts on a file: a green tick once it is safely up,
// the chasing arrows while it is not. Drawn rather than shipped as images so
// they take the row's colour and stay sharp at any scaling.
const SYNC_ARROWS =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="7" fill="currentColor"/>'
  + '<g class="cutline" stroke-width="1.2" stroke-linecap="butt">'
  + '<path d="M4.55 7.39A3.5 3.5 0 0 1 10.68 5.75"/>'
  + '<path d="M11.45 8.61A3.5 3.5 0 0 1 5.32 10.25"/>'
  + '</g>'
  + '<g class="cut">'
  + '<path d="M11.65 6.9 11.56 5.01 9.8 6.49Z"/>'
  + '<path d="M4.35 9.1 4.44 10.99 6.2 9.51Z"/>'
  + '</g>'
  + '</svg>';

const SYNC_ICONS = {
  stale: SYNC_ARROWS,
  running: SYNC_ARROWS,
  done:
    '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
    + '<circle cx="8" cy="8" r="7" fill="currentColor"/>'
    + '<path class="cutline" d="M4.8 8.3 6.9 10.4 11.2 5.9"'
    + ' stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>'
    + '</svg>',
  failed:
    '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
    + '<circle cx="8" cy="8" r="7" fill="currentColor"/>'
    + '<path class="cut" d="M7.1 3.9h1.8l-.25 5.2h-1.3z"/>'
    + '<circle class="cut" cx="8" cy="11.4" r="1"/>'
    + '</svg>',
};

const BACKUP_LABELS = {
  stale: 'Not backed up yet — waiting for the project to stay quiet',
  running: 'Backing up…',
  done: 'Backed up',
  failed: 'Backup failed — see the tooltip on the next attempt',
};

/**
 * Which badge a project's row should wear.
 *
 * Anything written since the last copy counts as out of date whether or not a
 * countdown is running yet, so a project being worked on shows the arrows the
 * moment its first line of output lands rather than waiting to go quiet.
 */
function syncIcon(projectPath) {
  // With backups off there is nothing for a badge to be honest about, so no
  // row wears one rather than every row wearing a permanent "not backed up".
  if (!backupsOn) return null;
  const state = backupState.get(projectPath);
  if (state === 'failed') return 'failed';
  if (state === 'running') return 'running';
  if (state === 'pending' || backupDirty.has(projectPath)) return 'stale';
  if (state === 'done') return 'done';
  return null;   // never touched this session, so nothing to claim either way
}

function setBackupState(projectPath, state) {
  if (state) backupState.set(projectPath, state);
  else backupState.delete(projectPath);
  paintProjectRow(projectPath);
}

/** Whether nothing under this project is mid-task, so it is safe to copy. */
function projectIsQuiet(projectPath) {
  const states = terminalsIn(projectPath).map((t) => t.state);
  const stage = STAGES.find((s) => states.includes(s));
  // No stage at all means no terminals, which is as quiet as it gets.
  return !stage || stage === 'ready';
}

/**
 * A terminal in this project just printed something, so its files may still be
 * moving. Marks it for copying and, if a countdown was already running, starts
 * that countdown over — it is re-armed by the idle timer once output stops.
 */
function noteProjectWrite(projectPath) {
  if (!backupsOn) return;
  const wasDirty = backupDirty.has(projectPath);
  backupDirty.add(projectPath);

  const timer = backupTimers.get(projectPath);
  if (!timer) {
    // The first write after a copy is what turns the tick back into arrows;
    // every write after that says nothing new, so the row is left alone.
    if (!wasDirty) paintProjectRow(projectPath);
    return;
  }
  clearTimeout(timer);
  backupTimers.delete(projectPath);
  setBackupState(projectPath, null);
}

/**
 * Arm or cancel a project's backup countdown. Called on every stage change, so
 * any terminal waking back up pushes the copy out of reach again.
 */
function scheduleBackup(projectPath, stage) {
  if (!backupsOn) return;

  // No stage at all means no terminals — a project whose last tab just closed
  // is as finished as one sitting green.
  const finished = !stage || stage === 'ready';
  const timer = backupTimers.get(projectPath);

  if (!finished) {
    if (timer) {
      clearTimeout(timer);
      backupTimers.delete(projectPath);
    }
    backupDirty.add(projectPath);
    setBackupState(projectPath, null);
    return;
  }

  if (timer) return;                                       // already counting
  if (!backupDirty.has(projectPath)) return;               // nothing new to copy
  if (backupState.get(projectPath) === 'running') return;

  setBackupState(projectPath, 'pending');
  backupTimers.set(projectPath, setTimeout(() => {
    backupTimers.delete(projectPath);
    runBackup(projectPath);
  }, BACKUP_QUIET_MS));
}

async function runBackup(projectPath) {
  if (!backupsOn) return;
  if (backupState.get(projectPath) === 'running') return;

  setBackupState(projectPath, 'running');
  // Cleared up front: anything written while the copy runs should re-arm the
  // countdown rather than be counted as covered by this pass.
  backupDirty.delete(projectPath);

  let result;
  try {
    result = await api.backup(projectPath);
  } catch (err) {
    result = { ok: false, message: err.message };
  }

  setBackupState(projectPath, result.ok ? 'done' : 'failed');

  const row = projectRows.get(projectPath);
  const badge = row && row.querySelector('.bsync');
  if (badge) badge.title = `Backup: ${result.message}`;

  // Most failures here are a race with Dropbox itself, which holds files open
  // while it uploads them and would have let go a moment later. One more go a
  // couple of minutes on clears that; anything still failing after it is a
  // real problem and is left showing red rather than retried on a loop.
  if (!result.ok && !retried.has(projectPath)) {
    retried.add(projectPath);
    setTimeout(() => {
      if (projectIsQuiet(projectPath)) runBackup(projectPath);
    }, BACKUP_RETRY_MS);
    return;
  }
  retried.delete(projectPath);
}

/**
 * Mirror every project once, in turn.
 *
 * The per-project trigger only fires for projects worked on inside Hangar,
 * which would leave anything edited in Cursor unprotected until the next time
 * a terminal happened to open there. Sweeping at launch closes that gap, and
 * costs almost nothing after the first run: a mirror walks a directory it has
 * already copied in milliseconds and moves only what changed.
 *
 * One at a time, and skipping anything mid-task, so it cannot compete with
 * work that has already started.
 */
let sweeping = false;
async function sweepAllProjects() {
  if (!backupsOn) return;
  if (sweeping) return;
  sweeping = true;

  try {
    for (const project of projects) {
      if (!projectIsQuiet(project.path)) continue;
      if (backupState.get(project.path) === 'running') continue;
      await runBackup(project.path);
    }
  } finally {
    sweeping = false;
  }
}

// ------------------------------------------------ dragging terminals about

// The terminal currently being carried, or null. It lives out here because the
// row that starts the drag and the list that receives it are built in separate
// closures, and because `paint` has to keep the class on a row that gets
// redrawn while it is mid-flight.
let dragId = null;

/**
 * Put `ids` back into the slots those same ids already hold in `order`.
 *
 * Reordering happens inside one project, but `order` is every terminal in the
 * window, so a project's terminals swap places with each other and keep the
 * positions they had in the global list. Anything the drag did not touch —
 * every other project's terminals, and the tab strip's idea of next and
 * previous — stays exactly where it was.
 */
function resequence(current, ids) {
  const moving = [...new Set(ids)].filter((id) => current.includes(id));
  const slots = new Set(moving);
  let next = 0;
  return current.map((id) => (slots.has(id) ? moving[next++] : id));
}

/** The row a drop at this height belongs above, or null for the end of the list. */
function rowUnder(list, y, dragged) {
  for (const row of list.children) {
    if (row === dragged) continue;
    const box = row.getBoundingClientRect();
    if (y < box.top + box.height / 2) return row;
  }
  return null;
}

/** Put the tab strip back in the order the sidebar was just dragged into. */
function applyTabOrder() {
  for (const id of order) {
    const tab = tabs.get(id);
    if (tab && tab.el) tablist.appendChild(tab.el);
  }
}

function renderSidebar() {
  projectlist.textContent = '';
  projectRows.clear();

  for (const project of projects) {
    const wrap = document.createElement('div');
    wrap.className = 'project';
    // Attached before it is filled, and everything below wrapped in a catch.
    // Painting a row does real work — stage colours, backup scheduling — and a
    // throw in the middle of it used to take the half-built project out of the
    // tree along with every project after it, which read as the sidebar
    // truncating itself the moment you touched a twisty.
    projectlist.appendChild(wrap);

    try {
      renderProject(project, wrap);
    } catch (err) {
      console.error(`Hangar: could not finish rendering ${project.path}`, err);
    }
  }
}

/** Fill one project's row and terminal list into an already-attached wrapper. */
function renderProject(project, wrap) {
  const mine = terminalsIn(project.path);

  // A project with nothing under it has nothing to expand into, so it keeps
  // neither its twisty nor any open state left over from the terminal that
  // just closed. The glyph goes, its 16px stays, so names stay in one column.
  if (mine.length === 0) expanded.delete(project.path);
  const open = expanded.has(project.path);
  if (open) wrap.classList.add('open');

  const row = document.createElement('div');
  row.className = 'project-row';
  row.title = `${project.path}\nDouble-click for a ${agent.label} terminal (shift for a plain shell)` +
    `\nRight-click for another agent, an earlier ${agent.label} session, the folder, or a rename or delete` +
    (mine.length ? '\nArrow expands' : '');
  row.innerHTML =
    '<span class="twisty"></span><span class="pname"></span>' +
    '<span class="server-running" hidden role="img" aria-label="Server processes running" title="Server processes running · startup scripts are active">' +
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3">' +
      '<rect x="2" y="2" width="12" height="5" rx="1.2"/><rect x="2" y="9" width="12" height="5" rx="1.2"/>' +
      '<path d="M7 4.5h5M7 11.5h5"/><path d="M4 4.5h1M4 11.5h1" stroke-width="2"/></svg></span>' +
    '<span class="bsync"></span>' +
    `<button class="add" title="New ${agent.label} terminal here (shift-click for a plain shell)">+</button>`;
  row.querySelector('.pname').textContent = project.name;
  projectRows.set(project.path, row);

  // Expanding is the twisty's job alone. The name belongs to the
  // double-click, and a name that also toggled would collapse the project out
  // from under the terminal the double-click just asked for.
  if (mine.length) {
    const twisty = row.querySelector('.twisty');
    twisty.textContent = '▶';
    twisty.title = 'Expand / collapse';
    twisty.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleProject(project.path);
    });
  }
  row.addEventListener('click', () => selectProject(project));
  row.addEventListener('dblclick', (e) => {
    if (e.target.classList.contains('add') || e.target.classList.contains('twisty')) return;
    newTerminal(project, e.shiftKey ? null : agent.command);
  });
  row.querySelector('.add').addEventListener('click', (e) => {
    e.stopPropagation();
    newTerminal(project, e.shiftKey ? null : agent.command);
  });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openProjectMenu(project, e.clientX, e.clientY);
  });
  wrap.appendChild(row);

  const list = document.createElement('div');
  list.className = 'termlist';
  wrap.appendChild(list);

  // The list takes the drop rather than each row, so the gap below the last
  // terminal is a landing place too, and so a pointer that strays off the rows
  // sideways does not keep dropping the drag. A terminal only ever lands in
  // the project it came from: the rest of the sidebar refuses the drag, which
  // is what makes a dragged row spring back rather than change projects.
  list.addEventListener('dragover', (e) => {
    const dragged = tabs.get(dragId);
    if (!dragged || !dragged.row || dragged.projectPath !== project.path) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    // Moved only when the answer changed: `insertBefore` relocates the node
    // every time it is called, and doing that on every dragover event makes
    // the row under the pointer flicker.
    const before = rowUnder(list, e.clientY, dragged.row);
    if (before !== dragged.row.nextSibling) list.insertBefore(dragged.row, before);
  });

  list.addEventListener('drop', (e) => {
    const dragged = tabs.get(dragId);
    if (!dragged || dragged.projectPath !== project.path) return;
    e.preventDefault();
    // The rows have been rearranged under the pointer all the way here, so the
    // list itself is the new order — read it back rather than working out
    // where the drop landed a second time.
    order = resequence(order, [...list.children].map((row) => row.dataset.tab));
    applyTabOrder();
  });

  for (const tab of mine) {
    const termRow = document.createElement('div');
    termRow.innerHTML =
      '<span class="dot"></span><span class="tname"></span><button class="x" title="Close">✕</button>';

    termRow.addEventListener('mousedown', (e) => {
      if (e.button === 1) { e.preventDefault(); closeTab(tab.id); return; }
      if (e.target.classList.contains('x')) return;
      activate(tab.id);
    });
    termRow.querySelector('.x').addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    });

    termRow.draggable = true;
    termRow.dataset.tab = tab.id;
    termRow.addEventListener('dragstart', (e) => {
      dragId = tab.id;
      e.dataTransfer.effectAllowed = 'move';
      // Nothing reads it, but a drag carrying no data at all is cancelled
      // outright by some builds before it ever reaches a drop target.
      e.dataTransfer.setData('text/plain', tab.id);
      termRow.classList.add('dragging');
    });
    // Fires after the drop, and after a drag abandoned anywhere else, so this
    // is the one place that has to put the sidebar back together — from
    // `order`, which the drop has either changed or left alone.
    termRow.addEventListener('dragend', () => {
      dragId = null;
      renderSidebar();
    });

    tab.row = termRow;
    list.appendChild(termRow);
    paint(tab);
  }

  paintProject(project.path);
}

/** Push a tab's current name and stage into both places that show it. */
function paint(tab) {
  const state = ' state-' + tab.state;
  const active = tab.id === activeId ? ' active' : '';

  if (tab.el) {
    tab.el.className = 'tab' + state + active;
    tab.el.querySelector('.label').textContent = tab.title;
    tab.el.title = `${tab.projectName} — ${tab.title}`;
  }
  if (tab.row) {
    // Output arriving mid-drag repaints the row, and rebuilding the class list
    // from scratch would drop the class that dims the terminal being carried.
    tab.row.className = 'term-row' + state + active + (tab.id === dragId ? ' dragging' : '');
    tab.row.querySelector('.tname').textContent = tab.title;
    tab.row.title = `${tab.title} — ${tab.state}` + '\nDrag to reorder';
  }
  paintProject(tab.projectPath);
}

function setState(tab, state) {
  if (tab.state === state) return;
  tab.state = state;
  paint(tab);
}

function setTitle(tab, title) {
  if (!title || tab.title === title) return;
  tab.title = title;
  paint(tab);
}

/**
 * Say why a terminal is not one, in the pane that was going to be it.
 *
 * A shell that cannot be spawned, or that exits the moment it is, used to leave
 * nothing at all behind — the sidebar was never redrawn, or the exit handler
 * closed the tab again within milliseconds — so asking for a terminal looked
 * exactly like asking for nothing. Whatever the shell or the spawn had to say
 * about it is the one thing that can tell you what to fix, and this pane is the
 * only place with room to print it.
 */
function reportFailure(tab, message) {
  tab.failed = true;
  setTitle(tab, 'failed');
  setState(tab, 'ready');

  tab.term.writeln('');
  tab.term.writeln('\x1b[31mHangar could not start this terminal.\x1b[0m');
  for (const line of String(message).split('\n')) tab.term.writeln(line);
  tab.term.writeln('');
  tab.term.writeln('\x1b[90mCtrl+Shift+W closes this tab.\x1b[0m');
  paint(tab);
}

// ------------------------------------------------------- new project modal

const modal = $('modal');
const modalName = $('modalname');
const modalError = $('modalerror');
const modalCreate = $('modalcreate');
const modalCancel = $('modalcancel');

const CREATE_LABEL = 'Create project folder';

let modalReturn = null;   // what had focus before the modal took it
let creating = false;

function modalOpen() {
  return !modal.hidden;
}

function openNewProject() {
  if (modalOpen()) return;

  modalReturn = document.activeElement;
  modalName.value = '';
  modalError.textContent = '';
  modalCreate.textContent = CREATE_LABEL;
  creating = false;
  checkName();

  const rootLabel = $('modalroot');
  rootLabel.textContent = projectsRoot;
  rootLabel.title = projectsRoot;

  modal.hidden = false;
  modalName.focus();
}

function closeNewProject() {
  if (!modalOpen()) return;
  modal.hidden = true;

  // Back to the terminal, which is where the keyboard belongs the rest of the
  // time; only if there isn't one does the thing that opened this get it back.
  const tab = tabs.get(activeId);
  if (tab) tab.term.focus();
  else if (modalReturn && modalReturn.focus) modalReturn.focus();
  modalReturn = null;
}

/**
 * Run the name rules over what has been typed so far, leaving the button and
 * the message line saying the same thing.
 *
 * An empty field is not a mistake yet, so it disables the button without
 * complaining about it — the modal opens quiet rather than opening in red.
 */
function checkName() {
  const raw = modalName.value;
  const result = ProjectName.validateProjectName(raw, {
    existing: projects.map((p) => p.name),
    ignored: ignoredNames,
  });

  modalCreate.disabled = creating || !result.ok;
  modalError.textContent = raw.trim() && !result.ok ? result.message : '';
  return result;
}

async function submitNewProject() {
  if (creating) return;

  const check = checkName();
  if (!check.ok) {
    modalError.textContent = check.message;
    modalName.focus();
    return;
  }

  creating = true;
  modalCreate.disabled = true;
  modalCreate.textContent = 'Creating…';

  let result;
  try {
    result = await api.createProject(check.name);
  } catch (err) {
    result = { ok: false, message: err.message };
  }

  creating = false;
  modalCreate.textContent = CREATE_LABEL;

  if (!result.ok) {
    // The main process is the one that actually touched the disk, so its
    // answer replaces whatever the field's own rules had to say.
    checkName();
    modalError.textContent = result.message;
    modalName.focus();
    modalName.select();
    return;
  }

  // The whole listing comes back with it, so the tree is rebuilt from what is
  // really on disk rather than from a row spliced in on trust.
  projects = result.projects;
  renderSidebar();
  closeNewProject();

  const row = projectRows.get(result.project.path);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

/**
 * Keep Tab inside the modal. Without this the last button hands focus off to
 * the sidebar behind the overlay, where it can be typed at unseen.
 */
function trapTab(e) {
  const stops = [modalName, modalCancel, modalCreate].filter((el) => !el.disabled);
  const i = stops.indexOf(document.activeElement);
  const next = e.shiftKey ? i - 1 : i + 1;
  if (i !== -1 && next >= 0 && next < stops.length) return;   // still inside

  e.preventDefault();
  e.stopPropagation();
  stops[e.shiftKey ? stops.length - 1 : 0].focus();
}

$('sidehead').addEventListener('dblclick', (e) => {
  if (e.target.closest('button')) return;   // the collapse arrow lives here too
  openNewProject();
});

modalName.addEventListener('input', () => checkName());
modalName.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  submitNewProject();
});

modalCreate.addEventListener('click', submitNewProject);
modalCancel.addEventListener('click', closeNewProject);

// Clicking off it dismisses, but only when the press started on the backdrop —
// otherwise a selection dragged out of the field would close the modal on
// release.
modal.addEventListener('mousedown', (e) => {
  if (e.target === modal) closeNewProject();
});

// --------------------------------------------------------- rename project

/**
 * Give a project a different name.
 *
 * It is a folder rename and nothing else. Two things elsewhere are keyed by the
 * old path and quietly stop matching, so the card says both rather than leaving
 * them to be discovered: claude's record of what has been asked in this folder,
 * which is what the menu this was opened from lists, and whatever is already
 * sitting in the backup folder under the old name.
 */

const ren = $('ren');
const renPath = $('renpath');
const renName = $('renname');
const renError = $('renerror');
const renNote = $('rennote');
const renConfirm = $('renconfirm');
const renCancel = $('rencancel');

const RENAME_LABEL = 'Rename folder';

let renaming = null;      // the project this dialog is about, while it is up
let renamingNow = false;
let renReturn = null;

function renameOpen() {
  return !ren.hidden;
}

function openRenameProject(project) {
  if (renameOpen()) return;

  renaming = project;
  renamingNow = false;
  renReturn = document.activeElement;

  renPath.textContent = project.path;
  renPath.title = project.path;
  renName.value = project.name;
  renError.textContent = '';
  renConfirm.textContent = RENAME_LABEL;

  // The backup half only while there is a backup folder for it to be true of.
  renNote.textContent = `The ${agent.label} sessions offered for this project are found by folder path,`
    + ` so there will be none to resume under the new name — ${agent.ownPicker} still has them.`
    + (backupsOn ? ' Anything already backed up stays under the old name, and the next backup makes a fresh copy.' : '');

  checkRename();

  ren.hidden = false;
  renName.focus();
  // The field opens holding the name it already has, which is there to be read
  // and then typed over.
  renName.select();
}

function closeRenameProject() {
  if (!renameOpen()) return;
  ren.hidden = true;
  renaming = null;

  const tab = tabs.get(activeId);
  if (tab) tab.term.focus();
  else if (renReturn && renReturn.focus) renReturn.focus();
  renReturn = null;
}

/**
 * Run the name rules over what has been typed, the same way the new-project
 * modal does, leaving the button and the message line saying the same thing.
 *
 * The folder's own name is filtered out of what it can clash with — otherwise
 * the field would open complaining that the project it is renaming exists — and
 * that same name leaves the button dead rather than red, since a name unchanged
 * so far is not a mistake, only nothing to do yet.
 */
function checkRename() {
  const raw = renName.value;
  const current = renaming ? renaming.name : '';
  const result = ProjectName.validateProjectName(raw, {
    existing: projects.map((p) => p.name).filter((n) => n.toLowerCase() !== current.toLowerCase()),
    ignored: ignoredNames,
  });

  const unchanged = result.ok && result.name === current;
  renConfirm.disabled = renamingNow || !result.ok || unchanged;
  renError.textContent = raw.trim() && !result.ok ? result.message : '';
  return unchanged ? { ok: false, message: `It is already called ${current}.` } : result;
}

async function submitRenameProject() {
  if (renamingNow || !renaming) return;

  const check = checkRename();
  if (!check.ok) {
    renError.textContent = check.message;
    renName.focus();
    return;
  }

  const project = renaming;
  renamingNow = true;
  renConfirm.disabled = true;
  renConfirm.textContent = 'Renaming\u2026';

  let result;
  try {
    result = await api.renameProject(project.path, check.name);
  } catch (err) {
    result = { ok: false, message: err.message };
  }

  renamingNow = false;
  renConfirm.textContent = RENAME_LABEL;

  if (!result.ok) {
    // The main process runs the same rules again and is the side that moved
    // the folder, so its answer replaces whatever the field made of it.
    checkRename();
    renError.textContent = result.message;
    renName.focus();
    renName.select();
    return;
  }

  // Nothing carries across. Every countdown and badge in here is remembered by
  // path, and none of them is true of the new one: the backup under the old
  // name is not this project's any more, and a countdown left armed would ask
  // the main process to mirror a folder that has moved.
  forgetProject(project.path);
  // The refreshed listing comes back with it, so the sidebar is rebuilt from
  // what is really on disk rather than from a row renamed on trust.
  projects = result.projects;
  renderSidebar();
  closeRenameProject();

  const row = projectRows.get(result.project.path);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

/** Keep Tab inside the dialog, the same way the other two do. */
function trapRenameTab(e) {
  const stops = [renName, renCancel, renConfirm].filter((el) => !el.disabled);
  const i = stops.indexOf(document.activeElement);
  const next = e.shiftKey ? i - 1 : i + 1;
  if (i !== -1 && next >= 0 && next < stops.length) return;

  e.preventDefault();
  e.stopPropagation();
  stops[e.shiftKey ? stops.length - 1 : 0].focus();
}

renName.addEventListener('input', () => checkRename());
renName.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  submitRenameProject();
});

renConfirm.addEventListener('click', submitRenameProject);
renCancel.addEventListener('click', closeRenameProject);

// Only when the press started on the backdrop, so a selection dragged out of
// the field does not dismiss on release. Not while the rename is in flight:
// the answer still has to land somewhere.
ren.addEventListener('mousedown', (e) => {
  if (e.target === ren && !renamingNow) closeRenameProject();
});

// --------------------------------------------------------- delete project

/**
 * Throw a project away, once.
 *
 * Everything else in Hangar is undone by doing it again — a terminal closed
 * reopens, a backup that failed runs again. This one is not, so it is the one
 * place that asks for a word instead of a click. The main process moves the
 * folder to the recycle bin rather than deleting it outright, which is the
 * difference between a mistake and a disaster, and the dialog says so.
 */

const del = $('del');
const delPath = $('delpath');
const delWarn = $('delwarn');
const delWord = $('delword');
const delError = $('delerror');
const delConfirm = $('delconfirm');
const delCancel = $('delcancel');

// The word, in the one form it is compared in. What is typed is trimmed and
// lowercased before it gets here, so DELETE and " delete " both count — the
// dialog is asking for deliberateness, not for accurate typing.
const DELETE_WORD = 'delete';

// Windows calls it the recycle bin and everyone else calls it the trash, and
// the dialog is promising the folder can be got back out of it — so it has to
// name the one this machine actually has.
const BIN = api.platform === 'win32' ? 'recycle bin' : 'trash';

const DELETE_LABEL = 'Delete project';

let deleting = null;   // the project this dialog is about, while it is up
let deletingNow = false;
let delReturn = null;

function deleteOpen() {
  return !del.hidden;
}

function openDeleteProject(project) {
  if (deleteOpen()) return;

  deleting = project;
  deletingNow = false;
  delReturn = document.activeElement;

  delPath.textContent = project.path;
  delPath.title = project.path;
  delWarn.textContent = `${project.name} and everything in it goes to the ${BIN}.`;
  delWord.value = '';
  delError.textContent = '';
  delConfirm.textContent = DELETE_LABEL;
  checkWord();

  del.hidden = false;
  delWord.focus();
}

function closeDeleteProject() {
  if (!deleteOpen()) return;
  del.hidden = true;
  deleting = null;

  const tab = tabs.get(activeId);
  if (tab) tab.term.focus();
  else if (delReturn && delReturn.focus) delReturn.focus();
  delReturn = null;
}

/** The button is dead until the word is typed. */
function checkWord() {
  const said = delWord.value.trim().toLowerCase() === DELETE_WORD;
  delConfirm.disabled = deletingNow || !said;
  return said;
}

/**
 * Everything this window remembers about a project that is no longer there.
 *
 * The backup bookkeeping is the part that matters: a countdown left armed
 * would fire minutes later and ask the main process to mirror a folder that
 * has gone, which fails and paints a red badge on a row nobody can see.
 */
function forgetProject(projectPath) {
  const timer = backupTimers.get(projectPath);
  if (timer) clearTimeout(timer);
  backupTimers.delete(projectPath);
  backupState.delete(projectPath);
  backupDirty.delete(projectPath);
  retried.delete(projectPath);
  expanded.delete(projectPath);
}

async function submitDeleteProject() {
  if (deletingNow || !deleting) return;
  if (!checkWord()) {
    delError.textContent = `Type ${DELETE_WORD} to confirm.`;
    delWord.focus();
    return;
  }

  const project = deleting;
  deletingNow = true;
  delConfirm.disabled = true;
  delConfirm.textContent = 'Deleting\u2026';

  let result;
  try {
    result = await api.deleteProject(project.path);
  } catch (err) {
    result = { ok: false, message: err.message };
  }

  deletingNow = false;
  delConfirm.textContent = DELETE_LABEL;

  if (!result.ok) {
    // The main process runs the same checks again and is the side that
    // touched the disk, so whatever it says replaces the dialog's own idea of
    // whether this was going to work.
    checkWord();
    delError.textContent = result.message;
    delWord.focus();
    delWord.select();
    return;
  }

  forgetProject(project.path);
  // The refreshed listing comes back with it, so the sidebar is rebuilt from
  // what is really on disk rather than from a row spliced out on trust.
  projects = result.projects;
  renderSidebar();
  closeDeleteProject();
}

/** Keep Tab inside the dialog, the same way the new-project one does. */
function trapDeleteTab(e) {
  const stops = [delWord, delCancel, delConfirm].filter((el) => !el.disabled);
  const i = stops.indexOf(document.activeElement);
  const next = e.shiftKey ? i - 1 : i + 1;
  if (i !== -1 && next >= 0 && next < stops.length) return;

  e.preventDefault();
  e.stopPropagation();
  stops[e.shiftKey ? stops.length - 1 : 0].focus();
}

delWord.addEventListener('input', () => {
  checkWord();
  delError.textContent = '';
});
delWord.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  submitDeleteProject();
});

delConfirm.addEventListener('click', submitDeleteProject);
delCancel.addEventListener('click', closeDeleteProject);

// Only when the press started on the backdrop, so a selection dragged out of
// the field does not dismiss on release. Not while the delete is in flight:
// the answer still has to land somewhere.
del.addEventListener('mousedown', (e) => {
  if (e.target === del && !deletingNow) closeDeleteProject();
});

// ------------------------------------------------------------ tab lifecycle

let idSeq = 0;

async function newTerminal(project, command = agent.command) {
  expanded.add(project.path);
  // The sidebar is redrawn whatever happened. A throw on the way up used to
  // skip it, which left the tab that had already been built listed nowhere and
  // the double-click that asked for it looking like it had missed.
  try {
    return await createTab(project, command);
  } catch (err) {
    console.error('Hangar: could not open a terminal', err);
    return null;
  } finally {
    renderSidebar();
  }
}

/**
 * Take over a terminal this window did not open.
 *
 * There are two ways one turns up: it was already running when the window was
 * built — the terminals outlive the window now — or a phone just started it.
 * Either way the pty, the name, the stage and the history are all over in the
 * main process already, so this builds the pane around them and replays what
 * was printed before we were looking.
 */
async function adoptSession(summary) {
  if (tabs.has(summary.id)) return tabs.get(summary.id);

  const tab = buildTab({
    id: summary.id,
    projectPath: summary.projectPath,
    projectName: summary.projectName || lastSegment(summary.projectPath),
    title: summary.title,
    state: summary.state,
  });
  // Very often a phone's: this is the path a terminal opened on the phone
  // arrives by, and the window has to know it does not own the width yet.
  tab.sizeOwner = summary.sizeOwner;

  // The history about to be replayed was drawn for the pty's size, so the pane
  // has to be that size while it is written. Left at the 80x24 a hidden pane is
  // built with, a wider TUI's redraws land chopped at column 80 — and showing
  // the pane later fits it back to the size the pty already is, so nothing is
  // resized, nothing repaints, and the mangled screen stays. Done before the
  // resize handler is wired, so this tells the pty nothing it does not know.
  if (summary.cols > 0 && summary.rows > 0) tab.term.resize(summary.cols, summary.rows);

  wireLiveTab(tab);

  // Only if there is nothing to interrupt. A terminal opened on the phone
  // appearing in the sidebar is welcome; it yanking the pane out from under
  // whatever is being read at the desk is not.
  const showing = !activeId && (!selectedProject || selectedProject.path === tab.projectPath);
  if (showing) activate(tab.id);

  updateEmpty();
  renderSidebar();

  // Same measurement problem as a terminal opened here, with the same answer —
  // except that an adopted one only gets to claim the width if it is the pane
  // on screen. A terminal running quietly behind another must not reflow the
  // shell to a pane nobody is looking at.
  if (showing) {
    await laidOut();
    refit(tab);
  }

  await hydrate(tab);
  return tab;
}

function lastSegment(p) {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || p || 'project';
}

/**
 * Fill a freshly built pane with what the terminal printed before it had one.
 *
 * Output does not stop while this is being asked for, so anything that lands
 * in between is held rather than written — and then written from exactly where
 * the history left off. Without that the first screenful of an adopted
 * terminal is the same few hundred characters twice.
 */
async function hydrate(tab) {
  tab.hydrating = [];
  let past;
  try {
    past = await api.history(tab.id, 0);
  } catch {
    past = null;
  }

  if (past && past.data) tab.term.write(past.data);
  tab.seq = past ? past.seq : 0;

  const held = tab.hydrating;
  tab.hydrating = null;
  for (const chunk of held) writeChunk(tab, chunk);
}

/**
 * Write a chunk that carries the sequence number it ends at, skipping whatever
 * of it the tab has already seen.
 */
function writeChunk(tab, { seq, data }, done) {
  if (typeof seq !== 'number') { tab.term.write(data, done); return; }

  // Already covered by the history replay: count it as seen and write nothing.
  if (seq <= tab.seq) {
    tab.seq = Math.max(tab.seq, seq);
    if (done) done();
    return;
  }

  const start = seq - data.length;
  const text = start >= tab.seq ? data : data.slice(tab.seq - start);
  tab.seq = seq;
  tab.term.write(text, done);
}

/** Everything a pane needs that does not depend on how the terminal started. */
function buildTab({ id, projectPath, projectName, title, state }) {
  const pane = document.createElement('div');
  // Hidden until something activates it. A terminal the phone opened builds a
  // pane over here too, and an unhidden one would land on top of whatever is
  // being read without anything having asked it to.
  pane.hidden = true;
  pane.className = 'pane';
  panes.appendChild(pane);

  const el = document.createElement('div');
  el.className = 'tab';
  el.innerHTML = '<span class="dot"></span><span class="label"></span><span class="close">✕</span>';
  tablist.appendChild(el);

  const term = new Terminal({
    scrollback: 100_000,
    // Windows first, then the macOS pair. None of the mac names exist on
    // Windows and none of the Windows ones exist on macOS, so each platform
    // falls through to its own without either having to be asked about.
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "Courier New", monospace',
    fontSize,
    lineHeight: 1.2,
    cursorBlink: true,
    cursorStyle: 'bar',
    allowProposedApi: true,
    scrollOnUserInput: true,
    smoothScrollDuration: 0,
    windowsPty: { backend: 'conpty' },
    theme: THEME,
    // OSC 8 hyperlinks (the ones Claude Code prints). xterm's default asks
    // "this link could be dangerous" and then calls window.open(), which
    // Hangar blocks; open them straight in the default browser instead.
    linkHandler: {
      activate: (_event, uri) => window.hangar.openLink(uri),
    },
  });

  const fit = new FitAddon.FitAddon();
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  // The addon's default handler calls window.open(), which in Electron makes
  // a new Hangar window; send the link to the default browser instead.
  term.loadAddon(new WebLinksAddon.WebLinksAddon((event, uri) => {
    event.preventDefault();
    window.hangar.openLink(uri);
  }));
  // File and folder paths an agent prints: the folder part shows the item in
  // its folder, the name opens it. Relative paths are read from the project.
  PathLinks.attachPathLinks(term, {
    cwd: () => projectPath,
    resolve: (cwd, texts) => window.hangar.resolvePaths(cwd, texts),
    open: (target, how) => window.hangar.openPath(target, how),
  });

  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';

  term.open(pane);

  // WebGL keeps big scrolling output smooth; fall back to the DOM renderer if
  // the GPU context is lost rather than leaving a blank pane.
  try {
    const webgl = new WebglAddon.WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    /* software rendering is fine, just slower */
  }

  const tab = {
    id, term, fit, search, el, pane,
    row: null,
    projectPath,
    projectName,
    title: title || 'shell',
    // The name and the coloured dot are worked out in the main process now, so
    // the sidebar here and the list on a phone cannot end up calling one
    // terminal two different things. Both arrive as session events.
    state: state || 'ready',
    // How far through this terminal's output the pane has got — which is what
    // lets a terminal that was already running be caught up on without
    // printing the join twice.
    seq: 0,
    hydrating: null,
    pending: 0,
    paused: false,
  };

  tabs.set(id, tab);
  order.push(id);

  el.addEventListener('mousedown', (e) => {
    if (e.button === 1) { e.preventDefault(); closeTab(tab.id); return; }
    if (e.target.classList.contains('close')) return;
    activate(tab.id);
  });
  el.querySelector('.close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(tab.id);
  });

  fit.fit();
  return tab;
}

/** The keyboard and the size, for a tab whose terminal is actually running. */
function wireLiveTab(tab) {
  const term = tab.term;
  tab.startedAt = Date.now();

  term.onData((data) => {
    if (data.length >= 8) api.pasteLog(`term.onData tab=${tab.id} len=${data.length}`); // TEMP
    sendInput(tab, data);
  });
  term.onResize(({ cols, rows }) => api.resize(tab.id, cols, rows));
  wireImages(tab);

  // Shift+Enter opens a new line instead of submitting. A terminal sends a bare
  // CR for both, so nothing on the far end can tell them apart; ESC+CR is the
  // sequence Claude Code's own /terminal-setup teaches other terminals to send
  // for this, and shells read it as a meta-return they have nothing to do with.
  // Attached after the pty exists so an early keypress has somewhere to go.
  term.attachCustomKeyEventHandler((e) => {
    // Ctrl+V and Alt+V are how Claude Code is asked to paste a picture. The
    // key still goes through untouched; Hangar only keeps a copy to show.
    if (e.type === 'keydown' && e.code === 'KeyV' && !e.shiftKey && !e.metaKey
        && (e.ctrlKey !== e.altKey)) {
      tab.paste.arm();
      return true;
    }
    // Shift+Backspace and Shift+Delete take out a whole word, back or forward.
    // Sent as Alt+Backspace and Alt+D, the word deletes Claude Code, Codex and
    // readline shells all already know.
    if (e.type === 'keydown' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
        && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      sendInput(tab, e.key === 'Backspace' ? '\u001b\u007f' : '\u001bd');
      return false;
    }
    if (e.type !== 'keydown' || e.key !== 'Enter') return true;
    if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return true;
    e.preventDefault();
    sendInput(tab, '\u001b\r');
    return false; // xterm must not also send the CR that would submit
  });

  paint(tab);
  return tab;
}

// ------------------------------------------------------------ pasted images

/**
 * The pictures pasted into a terminal, shown over its pane. The main process
 * keeps them (see images.js), so this only shows what it is told and passes
 * on what it sees: a paste going in, or an `[Image #N]` it has no picture for.
 */
function wireImages(tab) {
  const term = tab.term;
  tab.imagesAsked = 0;
  tab.images = PastedImages.createImageTray({
    host: tab.pane,
    term,
    remove: (key) => api.images.remove(tab.id, key),
  });
  tab.paste = PastedImages.createPasteWatcher({
    term,
    readImage: api.pasteImage,
    onCapture: (n, url) => api.images.add(tab.id, n, url),
  });
  tab.scanner = PastedImages.createPlaceholderScanner({
    term,
    knows: (n) => tab.images.knows(n),
    busy: () => tab.paste.busy(),
    ask: (n, snippet) => api.images.find(tab.id, n, snippet),
  });
  refreshImages(tab);
}

async function refreshImages(tab) {
  // Answers can cross on the way back; only the latest question's counts.
  const ask = ++tab.imagesAsked;
  const list = await api.images.list(tab.id);
  if (tabs.get(tab.id) !== tab || ask !== tab.imagesAsked || !tab.images) return;
  tab.images.set(list);
}

api.images.onChanged(({ id }) => {
  const tab = tabs.get(id);
  if (tab && tab.images) refreshImages(tab);
});

async function createTab(project, command) {
  // The pane is built first because a pty needs a size and the only honest
  // source of one is a terminal that has been laid out. It is keyed on a
  // placeholder until the main process says what the terminal is called: ids
  // belong to the side that keeps the list, now that two screens can both ask
  // for a terminal at the same moment.
  const tab = buildTab({
    id: 'pending-' + (++idSeq),
    projectPath: project.path,
    projectName: project.name,
    title: command || 'shell',
    state: 'ready',
  });

  activate(tab.id);
  updateEmpty();

  // A pane that has not been laid out has no size, and a terminal measured
  // while it is still hidden reports the 80x24 it was constructed with. That
  // number used to go straight to the pty, which then painted into the top-left
  // corner of a much larger pane — and stayed that way, because the handler
  // that reports later resizes is not attached until the pty exists. The first
  // window resize would fix it, which is a strange thing to have to do to every
  // new terminal. So: let the pane lay out, measure it, and start the shell at
  // the size it is actually going to be.
  await laidOut();
  refit(tab);

  let session;
  try {
    session = await api.create({
      cwd: project.path,
      projectName: project.name,
      command,
      cols: tab.term.cols,
      rows: tab.term.rows,
    });
  } catch (err) {
    reportFailure(tab, err && err.message ? err.message : String(err));
    return tab;
  }

  rekey(tab, session.id);
  tab.sizeOwner = session.sizeOwner;
  wireLiveTab(tab);

  // Anything that moved between the measurement above and the pty existing —
  // the sidebar being redrawn underneath it, a font still settling — is caught
  // here rather than waiting for the user to resize something.
  refit(tab);
  api.resize(tab.id, tab.term.cols, tab.term.rows);
  return tab;
}

/** The next frame, by which time the browser has laid out what was just added. */
function laidOut() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Move a tab off its placeholder onto the id the main process gave it. */
function rekey(tab, id) {
  tabs.delete(tab.id);
  order = order.map((x) => (x === tab.id ? id : x));
  if (activeId === tab.id) activeId = id;
  tab.id = id;
  tabs.set(id, tab);
}

function sendInput(tab, data) {
  // Typing into a terminal is the plainest statement there is that someone is
  // sitting at this window, so it takes the width back from a phone that had
  // reflowed this terminal to its own screen. Without this the only two ways
  // back were activating a tab and the window regaining focus — and neither
  // happens to a window that never lost focus in the first place, which is how
  // a terminal ended up staying phone-shaped while being typed into.
  //
  // Guarded rather than measured on every keystroke: when the width is already
  // this window's, which is nearly always, this costs one comparison.
  if (tab.sizeOwner && tab.sizeOwner !== 'desktop') refit(tab, { force: true });
  api.write(tab.id, data);
}

/**
 * `fromPath` is the project that was current before, for callers (picking a
 * project) that have already moved `selectedProject` on by the time they get
 * here.
 */
function activate(id, fromPath = selectedProject?.path) {
  const tab = tabs.get(id);
  if (!tab) return;
  const changedProject = fromPath !== tab.projectPath;
  activeId = id;
  selectedProject = { path: tab.projectPath, name: tab.projectName };
  projectWorkspace.show(selectedProject);

  for (const t of tabs.values()) {
    const on = t.id === id;
    t.pane.hidden = !on;
    paint(t);
  }
  for (const projectPath of projectRows.keys()) paintProjectRow(projectPath);
  updateEmpty();

  // A hidden pane has no size, so it can only be measured once visible.
  requestAnimationFrame(() => {
    if (activeId !== tab.id) return;
    refit(tab, { force: true });
    tab.term.focus();
    // A different project under the keyboard now: say so. The focus flash
    // waits on this same click, so it will not then repeat it.
    if (changedProject && flashAllowed()) flashProject(tab);
  });
}

/**
 * Fit a pane's terminal to the space it has.
 *
 * `force` also takes the width back from a phone that had reflowed this
 * terminal to its own screen. Only where sitting down at the window is the
 * point — activating a tab, bringing the window forward — because a phone
 * being used in another room should not have the terminal snatched out from
 * under it by a window nobody is looking at.
 */
function refit(tab, { force = false } = {}) {
  if (!tab || tab.pane.hidden) return;
  try { tab.fit.fit(); } catch { /* pane not laid out yet */ }

  if (!force || !tab.sizeOwner || tab.sizeOwner === 'desktop') return;
  tab.sizeOwner = 'desktop';
  api.claim(tab.id, tab.term.cols, tab.term.rows);
}

function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;

  clearTimeout(tab.idleTimer);
  clearTimeout(tab.classifyTimer);
  api.kill(id);
  if (tab.images) {
    tab.images.dispose();
    tab.scanner.dispose();
    tab.paste.dispose();
  }
  tab.term.dispose();
  tab.pane.remove();
  tab.el.remove();
  tabs.delete(id);
  order = order.filter((x) => x !== id);

  if (activeId === id) {
    selectProject({ path: tab.projectPath, name: tab.projectName });
  }

  renderSidebar();
  updateEmpty();
}

function cycle(delta) {
  if (order.length < 2) return;
  const i = order.indexOf(activeId);
  activate(order[(i + delta + order.length) % order.length]);
}

function activeProject() {
  const tab = tabs.get(activeId);
  if (tab) return { name: tab.projectName, path: tab.projectPath };
  return selectedProject || projects[0] || null;
}

// ---------------------------------------------------------------- pty wiring

api.onData((chunk) => {
  const tab = tabs.get(chunk.id);
  if (!tab) return;

  // Mid-adoption: this window is still waiting to be told what was printed
  // before it had a pane. Holding the chunk rather than writing it keeps the
  // two in order, and `hydrate` writes them once it knows where history ended.
  if (tab.hydrating) {
    tab.hydrating.push(chunk);
    noteOutput(tab, chunk.data);
    return;
  }

  const { data } = chunk;
  tab.pending += data.length;
  if (!tab.paused && tab.pending > HIGH_WATER) {
    tab.paused = true;
    api.flow(tab.id, true);
  }

  writeChunk(tab, chunk, () => {
    tab.pending -= data.length;
    if (tab.paused && tab.pending < LOW_WATER) {
      tab.paused = false;
      api.flow(tab.id, false);
    }
  });

  noteOutput(tab, data);
});

/**
 * What this window still does per chunk, now that naming and the stage dot are
 * the main process's job: notice that a project's files may have moved.
 *
 * Output is the only reliable sign of that. A terminal that never leaves
 * 'ready' — a short command, a stage the classifier does not recognise — would
 * otherwise never queue a backup.
 */
function noteOutput(tab) {
  noteProjectWrite(tab.projectPath);
}

/**
 * A terminal appeared, was renamed, changed stage, or went.
 *
 * All four used to be worked out here from the bytes. They are worked out once
 * in the main process now and broadcast to everything looking, which is what
 * makes a terminal a phone opened show up in this sidebar with the right name
 * and the right colour on it without this file knowing phones exist.
 */
api.onSession(({ kind, session }) => {
  const tab = tabs.get(session.id);

  if (kind === 'created') {
    // A terminal this window asked for arrives twice: once as this broadcast,
    // which can land before the call that asked for it has even returned, and
    // once as that call's answer. The answer is the one that owns the pane
    // that was already built for it, so the broadcast is ignored — otherwise
    // one click on `+` leaves two tabs behind for one shell.
    if (session.origin === 'desktop') return;
    if (!tab) adoptSession(session);
    return;
  }

  if (!tab) return;

  if (kind === 'updated') {
    setTitle(tab, session.title);
    setState(tab, session.state);

    // A phone let go of the width — it disconnected, or handed it back. It
    // returns the size it was using rather than one that fits here, so the
    // window has to say how big it actually is or go on painting into a
    // phone-shaped corner of itself.
    const wasOwned = tab.sizeOwner && tab.sizeOwner !== 'desktop';
    tab.sizeOwner = session.sizeOwner;
    if (wasOwned && session.sizeOwner === 'desktop' && tab.id === activeId) refit(tab, { force: true });
    return;
  }

  // 'closed' is handled by the exit event, which knows the difference between
  // a shell someone quit and one that never started.
});

// A terminal has gone quiet. Usually that is not a change of stage — it was
// already green — so it arrives separately from the stage events, and it is
// the moment the backup countdown can start.
api.onIdle(({ projectPath }) => paintProject(projectPath));

api.onProjectsChanged(() => refreshProjects());

async function refreshProjects() {
  const { projects: found, root, ignored } = await api.listProjects();
  projects = found;
  projectsRoot = root || '';
  ignoredNames = ignored || [];
  renderSidebar();
}

// Closing the tab is right for a shell you exited out of, and wrong for one
// that never got as far as a prompt — a shell that isn't there, a login profile
// that bailed, a `claude` that died on startup. Both arrive here as the same
// event, and the only thing separating them is how long the session lasted:
// nobody types `exit` inside a second and a half. So an instant death keeps its
// tab and prints its exit code rather than disappearing, which is the same
// thing as the click never having worked.
const DEAD_ON_ARRIVAL_MS = 1500;

api.onExit(({ id, exitCode }) => {
  const tab = tabs.get(id);
  if (tab && !tab.failed && Date.now() - tab.startedAt < DEAD_ON_ARRIVAL_MS) {
    reportFailure(tab, `The shell exited immediately with code ${exitCode}.`);
    return;
  }
  closeTab(id);
});

// -------------------------------------------------------------------- resizing

new ResizeObserver(() => refit(tabs.get(activeId))).observe(panes);

// Clicking into a terminal counts as sitting down at it too. Activating a tab
// already takes the width back, but clicking inside the tab that is already
// active is not activating anything.
panes.addEventListener('pointerdown', () => {
  const tab = tabs.get(activeId);
  if (tab && tab.sizeOwner && tab.sizeOwner !== 'desktop') refit(tab, { force: true });
});

// -------------------------------------------------------------------- find bar

function openFind() {
  findBar.hidden = false;
  findInput.select();
  findInput.focus();
}

function closeFind() {
  findBar.hidden = true;
  const tab = tabs.get(activeId);
  if (tab) {
    tab.search.clearDecorations();
    tab.term.focus();
  }
}

function runSearch(back) {
  const tab = tabs.get(activeId);
  const q = findInput.value;
  if (!tab || !q) return;
  const opts = {
    decorations: {
      matchOverviewRuler: '#4d9cf6',
      activeMatchColorOverviewRuler: '#f0c674',
      activeMatchBackground: '#f0c674',
      activeMatchBorder: '#f0c674',
      matchBackground: '#2d4b6e',
    },
  };
  if (back) tab.search.findPrevious(q, opts);
  else tab.search.findNext(q, opts);
}

findInput.addEventListener('input', () => runSearch(false));
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); runSearch(e.shiftKey); }
  if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});
$('findnext').addEventListener('click', () => runSearch(false));
$('findprev').addEventListener('click', () => runSearch(true));
$('findclose').addEventListener('click', closeFind);

// ----------------------------------------------------------------- clipboard

function copySelection() {
  const tab = tabs.get(activeId);
  if (!tab) return false;
  const sel = tab.term.getSelection();
  if (!sel) return false;
  api.copy(sel);
  tab.term.clearSelection();
  return true;
}

function pasteClipboard() {
  const tab = tabs.get(activeId);
  const text = api.paste();
  api.pasteLog(`pasteClipboard tab=${tab && tab.id} len=${text ? text.length : 0} from ${(new Error().stack || '').split('\n').slice(2, 4).map((l) => l.trim()).join(' <- ')}`); // TEMP
  if (tab && tab.paste) tab.paste.arm();
  // Through xterm rather than straight to the pty: it turns CRLF into CR and
  // wraps the text in bracketed-paste markers when the program asked for them,
  // so Claude Code knows exactly where the paste starts and ends instead of
  // guessing from timing. Comes back out through onData, so sendInput still
  // sees it.
  if (tab && text) tab.term.paste(text);
}

// Windows Terminal behaviour: right-click copies a selection if there is one,
// otherwise it pastes.
//
// Done on the right button's release rather than on `contextmenu`: one click
// is one mouseup, while right-click pastes were sometimes arriving twice
// (the pty write itself was checked and never duplicates). Capture phase, so xterm
// cannot swallow it when a program has asked for mouse events. `contextmenu`
// is still cancelled so no native menu opens. For a short while after a
// right-click paste, a native paste event (which would make xterm paste the
// same clipboard again) is dropped too.
let rightPasteAt = 0;
panes.addEventListener('mouseup', (e) => {
  if (e.button !== 2) return;
  if (!copySelection()) {
    rightPasteAt = Date.now();
    pasteClipboard();
  }
}, true);
panes.addEventListener('contextmenu', (e) => e.preventDefault());
// TEMP paste-debug: every mouse and clipboard event the panes see.
for (const type of ['mousedown', 'mouseup', 'contextmenu', 'auxclick', 'paste', 'pointerdown', 'pointerup']) {
  panes.addEventListener(type, (e) => {
    if (type !== 'paste' && e.button !== 2) return;
    api.pasteLog(`event ${type} button=${e.button} trusted=${e.isTrusted} ptr=${e.pointerType || ''} t=${e.timeStamp.toFixed(1)} target=${e.target.className || e.target.tagName}`);
  }, true);
}
panes.addEventListener('paste', (e) => {
  if (Date.now() - rightPasteAt > 1000) return;
  e.preventDefault();
  e.stopPropagation();
}, true);

// ------------------------------------------------------------------ font size

function setFontSize(next) {
  fontSize = Math.min(32, Math.max(8, next));
  localStorage.setItem('fontSize', String(fontSize));
  for (const t of tabs.values()) {
    t.term.options.fontSize = fontSize;
    refit(t);
  }
}

// ------------------------------------------------------------------ shortcuts

// Capture phase so these never reach the shell as keystrokes.
window.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  const shift = e.shiftKey;
  const swallow = () => { e.preventDefault(); e.stopPropagation(); };

  // A card owns the keyboard while it is up. Returning rather than swallowing
  // leaves ordinary keys to reach the fields, but stops every shortcut below
  // from acting on a window the user cannot see the state of.
  if (setupOpen()) {
    // Escape only means something once there is a saved state to fall back to;
    // on a first run there is nothing behind the card to escape to.
    if (e.key === 'Escape' && configured) { swallow(); closeSetup(); }
    return;
  }

  if (modalOpen()) {
    if (e.key === 'Escape') { swallow(); closeNewProject(); return; }
    if (e.key === 'Tab') trapTab(e);
    return;
  }

  // Same handling as the delete below, for the same reason: Escape backs out
  // right up until the answer is asked for, and does nothing once it is on its
  // way back.
  if (renameOpen()) {
    if (e.key === 'Escape') { swallow(); if (!renamingNow) closeRenameProject(); return; }
    if (e.key === 'Tab') trapRenameTab(e);
    return;
  }

  // Escape backs out of the delete right up until it is asked for; once it is
  // in flight there is nothing left to cancel, so the key does nothing rather
  // than closing a dialog whose answer is still coming.
  if (deleteOpen()) {
    if (e.key === 'Escape') { swallow(); if (!deletingNow) closeDeleteProject(); return; }
    if (e.key === 'Tab') trapDeleteTab(e);
    return;
  }

  // Same rule as the cards above, with one addition: the shortcut that opened
  // it also shuts it, so the panel is a toggle rather than something you have
  // to reach for the mouse to be rid of.
  if (procsOpen()) {
    if (e.key === 'Escape') { swallow(); closeProcs(); return; }
    if (ctrl && shift && e.code === 'KeyP') { swallow(); closeProcs(); }
    return;
  }

  // The project menu is dismissed by anything, so it does not swallow the key
  // that dismissed it — every shortcut below still fires, on a window that no
  // longer has a menu floating over it.
  if (menuOpen()) {
    closeProjectMenu();
    if (e.key === 'Escape') { swallow(); return; }
  }

  // A pasted picture open full size takes Escape and the arrows first.
  if (PastedImages.handleKey(e)) { swallow(); return; }

  if (e.key === 'F11') { swallow(); api.toggleFullScreen(); return; }

  if (ctrl && shift) {
    switch (e.code) {
      case 'KeyT': {
        swallow();
        const project = activeProject();
        if (project) newTerminal(project);
        return;
      }
      case 'KeyW': swallow(); if (activeId) closeTab(activeId); return;
      case 'KeyE': swallow(); toggleSidebar(); return;
      case 'KeyB': swallow(); zen = !zen; syncChrome(); return;
      case 'KeyF': swallow(); openFind(); return;
      case 'KeyP': swallow(); openProcs(); return;
      // Restart Hangar to pick up a change to it. The terminals live in the
      // pty host and carry on through it.
      case 'KeyR': swallow(); api.restart(); return;
      case 'KeyC': swallow(); copySelection(); return;
      case 'KeyV': swallow(); pasteClipboard(); return;
      case 'KeyK': {
        swallow();
        const tab = tabs.get(activeId);
        if (tab) tab.term.clear();
        return;
      }
      default: break;
    }
  }

  if (ctrl && e.code === 'Tab') { swallow(); cycle(shift ? -1 : 1); return; }

  if (ctrl && !shift) {
    if (e.code === 'Equal' || e.code === 'NumpadAdd') { swallow(); setFontSize(fontSize + 1); return; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') { swallow(); setFontSize(fontSize - 1); return; }
    if (e.code === 'Digit0') { swallow(); setFontSize(14); return; }
  }

  if (e.altKey && !ctrl && /^Digit[1-9]$/.test(e.code)) {
    const i = Number(e.code.slice(5)) - 1;
    if (order[i]) { swallow(); activate(order[i]); }
    return;
  }

  if (e.key === 'Escape' && !findBar.hidden) { swallow(); closeFind(); }

  // Typing with focus somewhere other than a text field (a sidebar button, the
  // page itself) goes to the open terminal, so there is no need to click back
  // into it first. The key that moved focus is sent along rather than lost.
  if (!ctrl && !e.altKey && e.key.length === 1 && !e.isComposing) {
    const tab = tabs.get(activeId);
    const target = document.activeElement;
    const inTerminal = tab && tab.pane.contains(target);
    const editable = target && target.closest && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
    // Space still presses a focused button rather than typing.
    const pressing = e.key === ' ' && target && target.closest && target.closest('button, summary, [role="button"]');
    if (tab && !inTerminal && !editable && !pressing) {
      swallow();
      tab.term.focus();
      tab.term.input(e.key, true);
    }
  }
}, true);

$('newtab').addEventListener('click', () => {
  const project = activeProject();
  if (project) newTerminal(project);
});
$('sidecollapse').addEventListener('click', toggleSidebar);
$('sideexpand').addEventListener('click', toggleSidebar);

// ------------------------------------------------------------ project flash

/** A steady hue per project name, so each project flashes its own colour. */
function projectHue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

// What is on screen right now, so the focus that brought the window back and
// the click that came with it do not play the same name twice.
let flashShowing = null;   // { path, at }

/**
 * How much of the bottom of the pane to leave clear: the line being typed on
 * and whatever sits under it (Claude Code's input box and status line), never
 * less than six rows and never more than half the terminal.
 */
function flashClearance(tab) {
  const pane = tab.pane;
  const screen = pane.querySelector('.xterm-screen');
  const term = tab.term;
  if (!screen || !term.rows) return 0;
  const rowHeight = screen.getBoundingClientRect().height / term.rows;
  const buf = term.buffer.active;
  const atBottom = buf.viewportY === buf.baseY;
  const fromCursor = atBottom ? term.rows - buf.cursorY + 1 : 0;
  const rows = Math.min(Math.max(6, fromCursor), Math.floor(term.rows / 2));
  const padBottom = parseFloat(getComputedStyle(pane).paddingBottom) || 0;
  return Math.round(rows * rowHeight + padBottom);
}

/**
 * Say, very large, which project the keyboard is about to type into. Coming
 * back from a browser or a video, or hopping between projects, is exactly
 * when it is easy to lose track.
 */
function flashProject(tab) {
  if (!tab || tab.pane.hidden) return;
  const flash = $('projectflash');
  const now = performance.now();
  // Already saying this very thing: leave it to finish rather than restart.
  if (flashShowing && flashShowing.path === tab.projectPath && now - flashShowing.at < 400) return;
  flashShowing = { path: tab.projectPath, at: now };

  $('projectflashname').textContent = tab.projectName;
  $('projectflashterm').textContent = tab.title;
  flash.style.setProperty('--flash-hue', projectHue(tab.projectName));
  flash.style.bottom = flashClearance(tab) + 'px';
  flash.classList.remove('show');
  void flash.offsetWidth;   // restart the animation if it is mid-run
  flash.classList.add('show');
  // animationend is the usual way out, but a throttled or interrupted
  // animation may never send it, and the wash must never be left up.
  clearTimeout(flashEndTimer);
  flashEndTimer = setTimeout(endFlash, 1800);
}

let flashEndTimer = 0;
function endFlash() {
  clearTimeout(flashEndTimer);
  $('projectflash').classList.remove('show');
  flashShowing = null;
}
$('projectflash').addEventListener('animationend', (e) => {
  if (e.target === e.currentTarget) endFlash();
});

function flashAllowed() {
  return !setupOpen() && !modalOpen() && !renameOpen() && !deleteOpen();
}

/*
 * Coming back to the window. Clicking into it is often also the click that
 * picks a different project, and that click lands just after the focus — so
 * wait for it, and name whatever is current once it has had its say.
 */
let focusFlashTimer = 0;
let focusFlashPending = false;

function flashAfterFocus() {
  focusFlashPending = false;
  clearTimeout(focusFlashTimer);
  if (flashAllowed()) flashProject(tabs.get(activeId));
}

window.addEventListener('pointerdown', () => {
  if (!focusFlashPending) return;
  clearTimeout(focusFlashTimer);
  // pointerup then click; a turn after the pointer lets go, both have run.
  window.addEventListener('pointerup', () => setTimeout(flashAfterFocus, 0), { once: true, capture: true });
  // A held button should not hold the flash back for ever.
  focusFlashTimer = setTimeout(flashAfterFocus, 600);
}, true);

window.addEventListener('blur', () => {
  focusFlashPending = false;
  clearTimeout(focusFlashTimer);
});

// Keep focus in the terminal when the window comes back.
window.addEventListener('focus', () => {
  const tab = tabs.get(activeId);
  // Keyboard (alt-tab) gets its flash almost at once; a click cancels this
  // and waits to see what it picked.
  focusFlashPending = true;
  clearTimeout(focusFlashTimer);
  focusFlashTimer = setTimeout(flashAfterFocus, 60);
  if (setupOpen()) { /* the card holds its own focus */ }
  else if (modalOpen()) modalName.focus();
  else if (renameOpen()) renName.focus();
  else if (deleteOpen()) delWord.focus();
  else if (tab && findBar.hidden) tab.term.focus();

  // Coming back to the window is someone sitting down at it, which is the
  // moment a terminal a phone had reflowed should go back to full width.
  refit(tab, { force: true });

  // Coming back after a while away is exactly when the bars are most likely to
  // be out of date. Cheap: the main process still decides when to really poll.
  refreshUsage();
});

// --------------------------------------------------------------------- usage

const usageBox = $('usage');
const usageNote = $('usagenote');
const usageBars = {
  fiveHour: { fill: $('usage5hfill'), pct: $('usage5hpct'), reset: $('usage5hreset') },
  sevenDay: { fill: $('usage7dfill'), pct: $('usage7dpct'), reset: $('usage7dreset') },
};

// The same short names the rows are labelled with.
const USAGE_LABELS = { fiveHour: '5h', sevenDay: '7d' };

// Said in full in the banner, which has the room for it and is being read once
// rather than glanced at — "7d" next to a bar is a label, but "7d limit
// reached" as the headline of a panel is a riddle.
const CAPPED_TITLES = { fiveHour: '5-hour limit reached', sevenDay: 'Weekly limit reached' };

// Asked for more often than the main process will actually fetch, because the
// countdown below has to keep moving between polls. The extra calls are served
// from the cache over there and never touch the network.
const USAGE_TICK_MS = 60_000;

/** A duration as the sidebar says it: "3d 4h", "2h 14m", "47m", or nothing at all. */
function formatIn(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;

  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `${mins}m`;

  // The weekly window is days out for most of its life, and "118h" is a sum.
  if (mins >= 24 * 60) {
    const days = Math.floor(mins / (24 * 60));
    const hrs = Math.floor((mins % (24 * 60)) / 60);
    return hrs ? `${days}d ${hrs}h` : `${days}d`;
  }

  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function drawBar({ fill, pct }, window) {
  if (!window) {
    fill.style.width = '0';
    fill.classList.remove('warn', 'hot');
    pct.textContent = '--';
    return;
  }

  fill.style.width = `${window.used}%`;
  fill.classList.toggle('warn', window.used >= 75 && window.used < 90);
  fill.classList.toggle('hot', window.used >= 90);
  pct.textContent = `${Math.round(window.used)}%`;
}

// ---------------------------------------------------------- the limit hit

/**
 * The banner, the pill, and the grey the sidebar goes while a usage window is
 * spent.
 *
 * A full bar and a red mist say "something is up"; neither says the one thing
 * actually worth knowing, which is when it stops. So the countdown gets a
 * panel of its own, at the top of the sidebar, in the largest type in the app —
 * and it ticks on its own clock rather than waiting on the next poll, because a
 * number that only moves once a minute is not one anybody trusts.
 *
 * The pill in the tab strip is the same message folded down. The strip is only
 * on screen while the sidebar is put away, so the two can never both be up.
 */

const cappedBox = $('capped');
const cappedTitle = $('cappedtitle');
const cappedClock = $('cappedclock');
const cappedWhen = $('cappedwhen');
const cappedPill = $('cappedpill');
const cappedPillText = $('cappedpilltext');

// The window that ran out, and when it lets go — null while there is headroom.
let capped = null;
let cappedTimer = null;

// Once the reset time has been and gone, the figures we are counting from are
// the stale side of history: the window has almost certainly reopened and only
// a fresh poll can say so. Asked for on this rhythm rather than every tick.
// The main process drops its own two-minute hold on the figures at the same
// moment, for a slightly shorter one, so each of these asks actually reaches
// the endpoint rather than the cache.
const CAPPED_RECHECK_MS = 20_000;
let recheckAt = 0;

/** The clock time a reset lands at, as the machine writes times. */
function formatAt(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * The countdown itself: "2h 14m" while there is more than an hour to go, then
 * "47:23" once there is not.
 *
 * Switching to minutes and seconds for the last hour is the whole reason this
 * is not just `formatIn`. An hour out, the minute is all anyone can use; inside
 * it, a figure that visibly moves is the difference between waiting and
 * wondering whether the thing is still running.
 */
function formatCountdown(ms) {
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return 'any moment';

  const secs = Math.ceil(ms / 1000);
  if (secs >= 3600) return formatIn(ms);

  const mins = Math.floor(secs / 60);
  return `${mins}:${String(secs % 60).padStart(2, '0')}`;
}

/** Redraw the banner and the pill from `capped` and the current time. */
function drawCapped() {
  const on = !!capped;

  cappedBox.hidden = !on;
  cappedPill.hidden = !on;
  projectlist.classList.toggle('capped', on);
  tabbar.classList.toggle('capped', on);
  if (!on) return;

  // Only when it has actually changed. This is a live region, and rewriting it
  // with the same string once a second would have a screen reader announce the
  // limit over and over for as long as the wait lasts.
  const title = CAPPED_TITLES[capped.window];
  if (cappedTitle.textContent !== title) cappedTitle.textContent = title;

  // A window whose reset time we could not read is still worth the banner —
  // the limit is real either way — but there is no honest number to put in it.
  if (!capped.resetsAt) {
    cappedClock.textContent = '—';
    cappedWhen.textContent = 'until the window resets';
    cappedPillText.textContent = `${USAGE_LABELS[capped.window]} limit reached`;
    cappedPill.title = CAPPED_TITLES[capped.window];
    return;
  }

  const left = capped.resetsAt - Date.now();
  const clock = formatCountdown(left);

  cappedClock.textContent = clock;
  cappedWhen.textContent = left > 0
    ? `until it resets, at ${formatAt(capped.resetsAt)}`
    : 'checking for the reset…';
  cappedPillText.textContent = `${USAGE_LABELS[capped.window]} · ${clock}`;

  // The pill is three or four characters of room, so the sentence it is
  // standing in for lives in its tooltip.
  cappedPill.title = left > 0
    ? `${CAPPED_TITLES[capped.window]} — resets at ${formatAt(capped.resetsAt)}`
    : `${CAPPED_TITLES[capped.window]} — checking for the reset`;

  // Past the reset and still being told we are capped means the figures in
  // hand are older than the window they describe. Ask for new ones.
  if (left <= 0 && Date.now() >= recheckAt) {
    recheckAt = Date.now() + CAPPED_RECHECK_MS;
    refreshUsage();
  }
}

/**
 * Take up, or put down, the whole capped presentation.
 *
 * The ticker only exists while a limit is actually spent, so the ordinary case
 * — which is every hour of most days — costs nothing at all.
 */
function setCapped(which, resetsAt) {
  if (!which) {
    capped = null;
    if (cappedTimer) { clearInterval(cappedTimer); cappedTimer = null; }
    drawCapped();
    return;
  }

  // Only a genuinely new wait — a different window, or a reset time that has
  // moved — starts the recheck rhythm over. Every poll while capped arrives
  // here saying the same thing, and letting those reset the throttle would put
  // the ticker and the poll in a loop asking each other once a second.
  const at = resetsAt || null;
  if (!capped || capped.window !== which || capped.resetsAt !== at) recheckAt = 0;

  capped = { window: which, resetsAt: at };
  if (!cappedTimer) cappedTimer = setInterval(drawCapped, 1000);
  drawCapped();
}

async function refreshUsage() {
  for (const id of ['claude', 'codex']) refreshAgentUsage(id);
  const requestedAgent = agent.id;
  let usage;
  try {
    usage = await api.usage();
  } catch {
    return; // leave whatever is drawn; the next tick can try again
  }

  if (requestedAgent !== agent.id) return;
  // No credentials, or a response we could not read. Nothing to say, so the
  // sidebar goes back to ending on the hint line.
  usageBox.hidden = !usage || !usage.available;
  if (usageBox.hidden) {
    setCapped(null, null);
    return;
  }

  drawBar(usageBars.fiveHour, usage.fiveHour);
  drawBar(usageBars.sevenDay, usage.sevenDay);

  // A window at 100% means no project can be worked on until it resets, which
  // the bars alone say far too quietly. The banner takes it over from here.
  const spent = USAGE_LABELS[usage.capped] ? usage.capped : null;
  setCapped(spent, spent ? usage[spent].resetsAt : null);

  const parts = [];

  // Always shown, capped or not: the banner is a louder copy of one of these,
  // not a replacement for the line the eye already knows where to find.
  for (const key of ['fiveHour', 'sevenDay']) {
    const left = usage[key] && formatIn(usage[key].resetsAt - Date.now());
    const reset = usageBars[key].reset;
    reset.hidden = !left;
    reset.querySelector('.usage-time').textContent = left || '';
  }

  // Only mentioned once the figures are actually old — during a rate-limit or
  // an outage these are the last good ones rather than the current ones, and
  // silently showing them as current would be the wrong kind of reassuring.
  if (usage.stale && usage.at) {
    parts.push([`as of ${new Date(usage.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`]);
  }

  usageNote.replaceChildren(...parts.flatMap((part, i) => (i ? [' · ', ...part] : part)));
  usageNote.hidden = parts.length === 0;
}

// ----------------------------------------------------------------- resources

async function refreshAgentUsage(id) {
  const name = $(`agent${id}`);
  try {
    const value = await api.agentUsage(id);
    const windows = value?.available
      ? [value.fiveHour, value.sevenDay].filter(w => w && Number.isFinite(w.used)) : [];
    if (!windows.length) throw new Error('Usage unavailable');
    const remaining = Math.max(0, 100 - Math.max(...windows.map(w => w.used)));
    name.dataset.usage = remaining === 0 ? 'empty' : remaining <= 25 ? 'low' : 'good';
    name.title = `${remaining}% remaining in the most depleted window${value.stale ? ' (last known usage)' : ''}`;
  } catch {
    name.dataset.usage = 'unknown';
    name.title = 'Usage unavailable';
  }
}

let showResources = true;
let showSensors = true;

/**
 * The Display tab. The graph and the temperature row each stop polling when
 * off; the rest only hide, through a class on <body> per part (see style.css).
 */
function applyResourceSetting(config) {
  const on = (k) => config[k] !== false;
  showResources = on('showResources');
  showSensors = on('showSensors');
  $('spark').hidden = !showResources;
  if (!showSensors) $('sensors').hidden = true;

  const body = document.body.classList;
  body.toggle('hide-usage', !on('showUsage'));
  body.toggle('hide-hint', !on('showHint'));
  body.toggle('hide-sensor-cpu', !on('sensorCpu'));
  body.toggle('hide-sensor-gpu', !on('sensorGpu'));
  body.toggle('hide-sensor-drive', !on('sensorDrive'));
  body.toggle('hide-sensor-watts', !on('sensorWatts'));

  if (showResources) tickSpark();
  if (showSensors) tickSensors();
}

/**
 * The line above the usage bars, and the panel behind it.
 *
 * The usage bars answer "how much Claude is left", where there are any to
 * answer it; this answers "what is that costing right now", which is the
 * question a terminal that has been quiet for ten minutes while a fan spins up
 * cannot answer on its own.
 *
 * Drawing it costs one `os.cpus()` read in the main process, so it runs the
 * whole time the window is up. What it opens is not free and does not.
 */

const spark = $('spark');
const sparkCanvas = $('sparkcanvas');
const sparkCpu = $('sparkcpu');
const sparkMem = $('sparkmem');

// A couple of minutes of history at the tick below, which is as much as a line
// this size can say anything with.
const SPARK_POINTS = 60;
const SPARK_TICK_MS = 2000;

const history = { cpu: [], mem: [] };

function pushPoint(series, value) {
  series.push(value);
  if (series.length > SPARK_POINTS) series.shift();
}

/**
 * Two filled lines on one grid, both 0-100, so they can share an axis without
 * either needing a label. CPU is the accent colour and drawn last, because it
 * is the one that moves; memory sits behind it as the slower, calmer shape.
 */
function drawSpark() {
  const dpr = window.devicePixelRatio || 1;
  const w = sparkCanvas.clientWidth;
  const h = sparkCanvas.clientHeight;
  if (!w || !h) return; // the sidebar is hidden; nothing to draw on

  if (sparkCanvas.width !== w * dpr || sparkCanvas.height !== h * dpr) {
    sparkCanvas.width = w * dpr;
    sparkCanvas.height = h * dpr;
  }

  const ctx = sparkCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // A floor and a half-way line, drawn whether or not there is data yet. The
  // first two minutes are spent filling this from the right, and without
  // something behind it those first few points read as a smudge rather than as
  // the beginning of a chart.
  ctx.strokeStyle = 'rgba(38, 42, 53, 0.9)';
  ctx.lineWidth = 1;
  for (const y of [h - 0.5, Math.round(h / 2) + 0.5]) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const line = (series, stroke, fill) => {
    if (series.length < 2) return;
    // Always the same horizontal scale, so a chart that has only been running
    // ten seconds grows from the right rather than stretching to fill.
    const step = w / (SPARK_POINTS - 1);
    const x = (i) => w - (series.length - 1 - i) * step;
    const y = (v) => h - 1 - (Math.max(0, Math.min(100, v)) / 100) * (h - 2);

    ctx.beginPath();
    ctx.moveTo(x(0), y(series[0]));
    for (let i = 1; i < series.length; i += 1) ctx.lineTo(x(i), y(series[i]));

    ctx.lineTo(x(series.length - 1), h);
    ctx.lineTo(x(0), h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(x(0), y(series[0]));
    for (let i = 1; i < series.length; i += 1) ctx.lineTo(x(i), y(series[i]));
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  };

  line(history.mem, '#6e7681', 'rgba(110, 118, 129, 0.16)');
  line(history.cpu, '#4d9cf6', 'rgba(77, 156, 246, 0.18)');
}

async function tickSpark() {
  if (!showResources) return;
  let stats;
  try {
    stats = await api.system();
  } catch {
    return; // leave the line as it is; the next tick can try again
  }

  pushPoint(history.cpu, stats.cpu);
  pushPoint(history.mem, stats.mem);
  sparkCpu.textContent = `${Math.round(stats.cpu)}%`;
  sparkMem.textContent = `${Math.round(stats.mem)}%`;
  drawSpark();
}

// ------------------------------------------------ temperatures and power

/**
 * The row under the sparkline. Its numbers come from MSI Afterburner and
 * HWiNFO via the main process (see `sensors.js`), on the sparkline's clock; the
 * child that reads them stops on its own once this stops asking, so turning the
 * resources setting off is enough to turn it off.
 */

const sensorsBox = $('sensors');
const sensorsHead = $('sensorshead');
const sensorsList = $('sensorslist');

let sensorsOpen = localStorage.getItem('sensorsOpen') === '1';
let lastSensors = null;

function showSensorsOpen() {
  sensorsHead.setAttribute('aria-expanded', String(sensorsOpen));
  sensorsList.hidden = !sensorsOpen;
  if (sensorsOpen && lastSensors) SensorsUI.paintList(sensorsList, lastSensors);
}

sensorsHead.addEventListener('click', () => {
  sensorsOpen = !sensorsOpen;
  localStorage.setItem('sensorsOpen', sensorsOpen ? '1' : '0');
  showSensorsOpen();
});
showSensorsOpen();

/** Every Display tickbox, as the config flags they are named for. */
function displayChoices() {
  const out = {};
  for (const box of document.querySelectorAll('[data-display]')) out[box.dataset.display] = box.checked;
  return out;
}

/** The CPU / GPU / watts boxes are dimmed while the row itself is off. */
function paintSensorSub() {
  const on = document.querySelector('[data-display="showSensors"]').checked;
  $('setupsensorsub').classList.toggle('off', !on);
}

document.querySelector('[data-display="showSensors"]').addEventListener('change', paintSensorSub);

/**
 * Which of those tools answered, for the line under the setting. The reader may
 * still be starting when Settings opens, so this waits a few ticks for its
 * first line before saying anything.
 */
async function paintSensorSources() {
  const out = $('setupsensors');
  out.textContent = 'Looking for sensor sources…';
  let reading = null;
  for (let i = 0; i < 6; i += 1) {
    try { reading = await api.sensors(); } catch { reading = null; }
    if (!reading || !reading.pending) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!reading || !reading.available) {
    out.textContent = 'Temperature and power readings are Windows-only for now.';
    return;
  }
  if (reading.pending) { out.textContent = ''; return; }

  const names = { afterburner: 'MSI Afterburner', hwinfo: 'HWiNFO', nvidia: 'the NVIDIA driver', drives: 'your NVMe drives' };
  const found = reading.sources.map((s) => names[s] || s);
  const h = reading.headline;
  if (!found.length) {
    out.textContent = 'Found nothing to read from right now, so the temperature line is hidden.';
  } else if (h.cpuTemp == null) {
    out.textContent = `Reading from ${found.join(' and ')}. No CPU temperature yet — start Afterburner or HWiNFO for that.`;
  } else {
    out.textContent = `Reading from ${found.join(' and ')}.`;
  }
}

async function tickSensors() {
  if (!showSensors) { sensorsBox.hidden = true; return; }
  let reading;
  try {
    reading = await api.sensors();
  } catch {
    return;
  }
  if (!reading || !reading.available) { sensorsBox.hidden = true; return; }
  if (reading.pending) return; // the reader is starting; keep whatever is shown

  // Nothing to show means neither tool is running (or HWiNFO has no sensors
  // ticked for the gadget), and an empty row would only be a question mark.
  if (!reading.sources.length) { sensorsBox.hidden = true; return; }
  sensorsBox.hidden = false;

  SensorsUI.paintHead(sensorsHead, reading.headline, reading.limits);

  const from = reading.sources.map((s) => ({ hwinfo: 'HWiNFO', nvidia: 'the NVIDIA driver', drives: 'Windows (drives)' }[s] || 'MSI Afterburner')).join(' and ');
  sensorsHead.title = `Temperature and power draw, from ${from}. Click for every reading.`;

  lastSensors = reading;
  if (sensorsOpen) SensorsUI.paintList(sensorsList, reading);
}

window.addEventListener('resize', drawSpark);

/**
 * The very first read has nothing to subtract from and can only answer zero, so
 * it is thrown away rather than drawn — otherwise every launch would open on a
 * dip to nothing that never happened. What follows is measured over a whole
 * tick, which is also the shortest window the kernel's tick counters can say
 * anything useful about.
 */
async function startSpark() {
  try {
    if (showResources) await api.system();
  } catch { /* the interval below will try again */ }
  setInterval(tickSpark, SPARK_TICK_MS);
  // Its own clock, so the temperatures can be on with the graph off.
  setInterval(tickSensors, SPARK_TICK_MS);
}

// ------------------------------------------------------- the processes panel

const procs = $('procs');
const procsList = $('procslist');
const procsSub = $('procssub');
const procsGpu = $('procsgpu');
const procsGpuWrap = $('procsgpuwrap');

let procsReturn = null;
let procsView = null;

// Which job rows are expanded, by pid. Kept out here so a repaint every two
// seconds does not fold everything the moment you open it.
const openJobs = new Set();

function procsOpen() {
  return !procs.hidden;
}

function mb(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

function pct(n) {
  return n >= 10 ? `${Math.round(n)}%` : `${n.toFixed(1)}%`;
}

function mk(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** One number in the row's right-hand column, dimmed when it is nothing. */
function metric(value, text, hot = 60) {
  const node = mk('span', 'proc-metric', text);
  if (!value) node.classList.add('zero');
  else if (value >= hot) node.classList.add('hot');
  return node;
}

function jobRow(job, showGpu) {
  const row = mk('div', 'proc-job');
  const head = mk('button', 'proc-row');

  const open = openJobs.has(job.pid);
  head.appendChild(mk('span', `proc-twist${job.children.length ? '' : ' none'}`,
    job.children.length ? (open ? '–' : '+') : ''));

  const label = mk('span', 'proc-label');
  label.appendChild(mk('span', 'proc-name', job.label));
  // The ports are the answer to "what is this and how do I reach it", so they
  // sit with the name rather than in the numbers on the right.
  for (const port of job.ports) label.appendChild(mk('span', 'proc-port', `:${port}`));
  head.appendChild(label);

  if (job.count > 1) head.appendChild(mk('span', 'proc-count', `${job.count}`));
  head.appendChild(metric(job.cpu, pct(job.cpu)));
  if (showGpu) head.appendChild(metric(job.gpu, pct(job.gpu)));
  head.appendChild(metric(job.rss, mb(job.rss), Infinity));

  head.title = `pid ${job.pid}`;
  head.addEventListener('click', () => {
    if (!job.children.length) return;
    if (openJobs.has(job.pid)) openJobs.delete(job.pid); else openJobs.add(job.pid);
    paintProcs();
  });
  row.appendChild(head);

  if (open && job.children.length) {
    const kids = mk('div', 'proc-kids');
    for (const child of job.children) {
      const line = mk('div', 'proc-row child');
      line.appendChild(mk('span', 'proc-twist none', ''));

      const label2 = mk('span', 'proc-label');
      label2.appendChild(mk('span', 'proc-name', child.label));
      for (const port of child.ports || []) label2.appendChild(mk('span', 'proc-port', `:${port}`));
      line.appendChild(label2);

      line.appendChild(mk('span', 'proc-count', ''));
      line.appendChild(metric(child.cpu, pct(child.cpu)));
      if (showGpu) line.appendChild(metric(child.gpu || 0, pct(child.gpu || 0)));
      line.appendChild(metric(child.rss, mb(child.rss), Infinity));
      kids.appendChild(line);
    }
    row.appendChild(kids);
  }

  return row;
}

function paintProcs() {
  if (!procsOpen()) return;

  const showGpu = procsGpu.checked;
  procsList.classList.toggle('with-gpu', showGpu);

  if (!procsView) {
    procsList.replaceChildren(mk('p', 'proc-empty', 'Looking…'));
    return;
  }

  const busy = procsView.sessions.filter((s) => s.jobs.length);
  const quiet = procsView.sessions.length - busy.length;

  if (!busy.length) {
    procsList.replaceChildren(mk('p', 'proc-empty', procsView.sessions.length
      ? 'Nothing running. Every terminal is sitting at its prompt.'
      : 'No terminals open.'));
  } else {
    const frag = document.createDocumentFragment();

    // Two columns of percentages with nothing to tell them apart is a puzzle,
    // so the numbers are named once at the top rather than on every row.
    const header = mk('div', 'proc-row head');
    header.appendChild(mk('span', 'proc-twist none', ''));
    header.appendChild(mk('span', 'proc-label'));
    header.appendChild(mk('span', 'proc-count', ''));
    header.appendChild(mk('span', 'proc-metric', 'cpu'));
    if (showGpu) header.appendChild(mk('span', 'proc-metric', 'gpu'));
    header.appendChild(mk('span', 'proc-metric', 'ram'));
    frag.appendChild(header);

    for (const session of busy) {
      const group = mk('div', 'proc-session');
      const head = mk('div', 'proc-session-head');
      head.appendChild(mk('span', 'proc-session-name', session.title));
      if (session.projectName) {
        head.appendChild(mk('span', 'proc-session-project', session.projectName));
      }
      group.appendChild(head);
      for (const job of session.jobs) group.appendChild(jobRow(job, showGpu));
      frag.appendChild(group);
    }
    procsList.replaceChildren(frag);
  }

  const totals = procsView.totals;
  const parts = [
    `${totals.jobs} ${totals.jobs === 1 ? 'job' : 'jobs'}`,
    `${pct(totals.cpu)} cpu`,
    mb(totals.rss),
  ];
  if (quiet) parts.push(`${quiet} idle ${quiet === 1 ? 'terminal' : 'terminals'}`);
  procsSub.textContent = parts.join(' · ');
}

async function openProcs() {
  if (procsOpen()) return;
  procsReturn = document.activeElement;
  procs.hidden = false;
  procsView = null;
  paintProcs();

  let started;
  try {
    started = await api.processes.start();
  } catch {
    started = { ok: false, gpuAvailable: false };
  }

  // The counter only exists on Windows, so elsewhere the box is not offered
  // rather than offered and broken.
  procsGpuWrap.hidden = !started.gpuAvailable;

  if (!started.ok) {
    procsSub.textContent = 'Could not read the process list on this machine.';
    procsList.replaceChildren(mk('p', 'proc-empty',
      'Hangar asks the system for this and got no answer. Everything else keeps working.'));
  }

  $('procsclose').focus();
}

function closeProcs() {
  if (!procsOpen()) return;
  procs.hidden = true;

  // Nothing is looking at it, so nothing should be measuring for it. The panel
  // is the only reason the sampler exists. Not awaited, and a failure here is
  // not worth a word — the main process stops it on the window closing too.
  api.processes.stop().catch(() => {});
  procsView = null;

  if (procsReturn && procsReturn.focus) procsReturn.focus();
  procsReturn = null;
}

// Only ever arrives while the panel is open, because the sampler only runs then.
api.processes.onView((view) => {
  procsView = view;
  paintProcs();
});

spark.addEventListener('click', openProcs);
$('procsclose').addEventListener('click', closeProcs);

// A click on the backdrop rather than the card is a click at the window behind
// it, which is the same "I am done with this" the close button is.
procs.addEventListener('mousedown', (e) => {
  if (e.target === procs) closeProcs();
});

procsGpu.addEventListener('change', () => {
  api.processes.gpu(procsGpu.checked).catch(() => {});
  // The column appears now rather than when the first slow answer lands, so the
  // tick reads as having done something.
  paintProcs();
});

// ------------------------------------------------------------------ settings

/**
 * The setup screen, which is also the settings screen.
 *
 * It is the first thing a new install shows, before the sidebar has anything in
 * it, because until someone says where their projects are there is nothing to
 * list. Reopening it later from the sidebar foot is the same card with the
 * saved answers in the fields and a Cancel button that means something.
 *
 * Validation lives in the main process rather than here. Both fields are paths
 * on disk, and only that side can actually look; a copy of the rules over here
 * would only be a second opinion that is sometimes wrong.
 */

const setup = $('setup');
const setupTitle = $('setuptitle');
const setupIntro = $('setupintro');
const setupTabs = $('setuptabs');
const setupRemote = $('setupremote');
const setupRemoteBox = $('setupremotebox');
const setupRemotePort = $('setupremoteport');
const setupRemoteError = $('setupremoteerror');
const setupAutoStart = $('setupautostart');
const setupMinimised = $('setupminimised');
const remoteState = $('remotestate');
const remoteAddresses = $('remoteaddresses');
const remoteCode = $('remotecode');
const remoteCodeValue = $('remotecodevalue');
const remoteCodeNote = $('remotecodenote');
const remoteDevices = $('remotedevices');
const setupProjects = $('setupprojects');
const setupProjectsError = $('setupprojectserror');
const setupAgents = [...document.querySelectorAll('input[name="agent"]')];
const setupAgentNote = $('setupagentnote');
const setupBackup = $('setupbackup');
const setupBackupBox = $('setupbackupbox');
const setupBackupRoot = $('setupbackuproot');
const setupBackupError = $('setupbackuperror');
const setupDropbox = $('setupdropbox');
const setupEnvNote = $('setupenvnote');
const setupSave = $('setupsave');
const setupCancel = $('setupcancel');

let configured = false;   // false only until the first save ever
let backupsOn = false;    // what the app is currently running with
let setupReturn = null;

function setupOpen() {
  return !setup.hidden;
}

function paintBackupBox() {
  setupBackupBox.classList.toggle('off', !setupBackup.checked);
  setupBackupRoot.disabled = !setupBackup.checked;
}

// The consequence of each answer that is not obvious from the word itself.
// Both are about the sidebar, which is where the difference actually shows.
const AGENT_NOTES = {
  claude: 'The 5h and 7d bars at the foot of the sidebar are Claude Code\u2019s own numbers, read'
    + ' from its credentials on this machine — so they are there under this and nowhere else.',
  codex: 'Codex publishes nothing the 5h and 7d bars could be read from, so the sidebar loses'
    + ' them. Resuming works from Codex\u2019s own session files, but it keeps no record of which'
    + ' sessions are open, so the menu cannot grey out one that is already running.',
};

function chosenAgent() {
  const picked = setupAgents.find((radio) => radio.checked);
  return Agents.get(picked && picked.value).id;
}

function paintAgentNote() {
  setupAgentNote.textContent = AGENT_NOTES[chosenAgent()] || '';
  setupAgentNote.hidden = !setupAgentNote.textContent;
}

function paintRemoteBox() {
  setupRemoteBox.classList.toggle('off', !setupRemote.checked);
  setupRemotePort.disabled = !setupRemote.checked || envLocked.remotePort;
  $('remotepair').disabled = !setupRemote.checked;
}

// ---------------------------------------------------------- the six groups

const PANELS = ['projects', 'agent', 'display', 'backups', 'phone', 'startup'];
let panel = 'projects';

function showPanel(name, { firstRun = false } = {}) {
  panel = PANELS.includes(name) ? name : 'projects';

  for (const field of document.querySelectorAll('.setup-field[data-panel]')) {
    // A first run has no strip and asks its two questions together — the two
    // that have to be answered before anything else means anything.
    field.hidden = firstRun
      ? !['projects', 'backups'].includes(field.dataset.panel)
      : field.dataset.panel !== panel;
  }

  for (const tab of setupTabs.querySelectorAll('.setup-tab')) {
    tab.classList.toggle('on', tab.dataset.panel === panel);
    tab.setAttribute('aria-selected', tab.dataset.panel === panel ? 'true' : 'false');
  }

  // Only worth asking about while the tab that shows it is on screen.
  if (panel === 'phone') refreshRemote();
}

for (const tab of document.querySelectorAll('.setup-tab')) {
  tab.addEventListener('click', () => showPanel(tab.dataset.panel));
}

// ---------------------------------------------------------- phone access

// What is on screen is a listening port and a device list, both of which can
// change without anybody touching this card — a phone connects, the server
// comes up on Save — so the panel is repainted from the main process rather
// than from what the fields say.
let envLocked = { projectsRoot: false, backupRoot: false, remotePort: false };
let codeTimer = null;

function relative(ms) {
  if (!ms) return '';
  const mins = Math.round((Date.now() - ms) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

async function refreshRemote() {
  let status;
  try {
    status = await api.remote.status();
  } catch {
    return;
  }

  if (status.error) {
    remoteState.textContent = '';
    setupRemoteError.textContent = status.error;
  } else {
    setupRemoteError.textContent = '';
    remoteState.textContent = status.running
      ? `listening — phones can connect`
      : (status.enabled ? 'starting…' : 'off — tick the box and Save');
  }

  remoteAddresses.textContent = '';
  for (const addr of status.addresses || []) {
    const chip = document.createElement('span');
    // A VPN or mesh address works only from a phone on the same mesh, and from
    // any other phone it fails by going quiet rather than by saying no — which
    // is indistinguishable from a firewall, from the wrong wifi, and from the
    // PC being off. Two addresses in a row with nothing to choose between them
    // is a coin flip nobody knows they are making, so the odd one says so.
    const overlay = addr.kind === 'overlay';
    chip.className = 'remote-address' + (overlay ? ' overlay' : '');
    chip.textContent = `${addr.address}:${status.port}`;
    chip.title = overlay
      ? `${addr.name} — a VPN address. Only works from a phone on the same VPN; use it away from home.`
      : `${addr.name} — this network. Use this one.`;

    if (overlay) {
      const tag = document.createElement('span');
      tag.className = 'remote-address-tag';
      tag.textContent = 'VPN';
      chip.appendChild(tag);
    }
    remoteAddresses.appendChild(chip);
  }
  if (!(status.addresses || []).length) {
    const none = document.createElement('span');
    none.className = 'remote-empty';
    none.textContent = 'This PC does not appear to be on a network.';
    remoteAddresses.appendChild(none);
  }

  paintFirewall(status.firewall, status.port, (status.devices || []).length);
  paintDevices(status.devices || [], status.connected || []);
  paintCode(status.code);
}

/**
 * Say when Windows is dropping everything the phone sends.
 *
 * Only shown when the rules actually say Block. `known: false` means the check
 * could not read them — a Windows that answers `netsh` in another language, or
 * a platform that has no such thing — and a warning nobody can act on, on a
 * machine that may well be fine, is worse than no warning.
 */
/**
 * What the firewall has to say, and how loudly.
 *
 * There are two findings here and they deserve very different volumes. A Block
 * rule naming Hangar is a mistake with a fix, and it is worth shouting about. A
 * rule that blocks the whole local network is somebody's deliberate policy —
 * worth stating, because it is invisible otherwise and it will be why the LAN
 * route does not work, but it is not a fault and it is not always in the way:
 * a phone reaching Hangar over a mesh VPN never touches it.
 *
 * So the second one goes quiet once a phone has actually been paired. Shouting
 * "Windows Firewall is blocking this" at someone whose phone is connected and
 * working teaches them to ignore the panel, and then it will not be believed on
 * the day it is right.
 */
function paintFirewall(state, port, pairedCount) {
  const box = $('firewallwarn');
  const catchAll = (state && state.catchAll) || [];
  box.hidden = !state || !state.known || (!state.blocked && !catchAll.length);
  if (box.hidden) return;

  const parts = [];
  // Loud only when something is genuinely broken: a rule aimed at Hangar, or a
  // blanket block on a machine that has never managed to pair a phone at all.
  const loud = Boolean(state.blocked) || pairedCount === 0;

  if (state.blocked) {
    const where = (state.profiles || []).join(' and ') || 'this';
    parts.push(
      `There is a rule set to block Hangar on ${where} networks, so your phone's connection `
      + 'is thrown away rather than refused — which is why it sits saying "connecting" and '
      + 'never stops. Windows writes that rule when its "allow access" prompt is answered '
      + 'with the box for this kind of network unticked, and it never asks again.',
      'The button asks Windows for permission to replace it with one that allows just port '
      + `${port} and the search Hangar answers, and only from other devices on this network.`,
    );
  }

  // The rule that names no program, and so blocks Hangar without ever
  // mentioning it. Windows lets a block beat any allowance beside it.
  if (catchAll.length) {
    const names = catchAll.map((name) => `"${name}"`).join(', ');
    const subject = catchAll.length === 1 ? 'A rule' : 'Rules';

    parts.push(loud
      ? `${subject} named ${names} block everything arriving at this PC, without naming any `
        + 'program. Windows lets a block beat any allowance beside it, so this stops the '
        + 'phone however the rest of this panel is set — and because it never mentions '
        + 'Hangar, nothing here would otherwise say so.'
      : `${subject} named ${names} block everything arriving at this PC over the local `
        + 'network. That is not a fault and Hangar has not touched it — it only means a '
        + 'phone cannot reach the addresses above by being on the same wifi.');

    parts.push(loud
      ? 'Hangar will not touch that one: somebody wrote it on purpose. To let the phone '
        + `through, narrow it so it does not cover this machine on port ${port} — the usual `
        + 'way is to exclude the phone\'s own address from it, which is what "all other '
        + 'devices" was probably meant to say in the first place.'
      : 'A phone on a mesh VPN is unaffected, because that traffic arrives on its own '
        + 'address rather than the local one — which is why a VPN address is listed here '
        + 'and why it keeps working away from the house.');
  }

  $('firewallhead').textContent = state.blocked
    ? 'Windows Firewall is blocking this'
    : (loud ? 'A firewall rule is blocking this' : 'The local network route is closed');

  box.classList.toggle('quiet', !loud);
  $('firewalltext').textContent = parts.join('\n\n');
  $('firewallfix').hidden = !state.blocked;
  $('firewallnote').textContent = '';
}

$('firewallfix').addEventListener('click', async () => {
  const button = $('firewallfix');
  button.disabled = true;
  $('firewallnote').textContent = 'Waiting for Windows…';

  let result;
  try {
    result = await api.remote.fixFirewall();
  } catch (err) {
    result = { ok: false, message: err.message };
  }

  button.disabled = false;
  $('firewallnote').textContent = result.ok ? 'Done — try the phone again.' : result.message;
  refreshRemote();
});

function paintDevices(devices, connected) {
  remoteDevices.textContent = '';

  if (!devices.length) {
    const none = document.createElement('div');
    none.className = 'remote-empty';
    none.textContent = 'None yet.';
    remoteDevices.appendChild(none);
    return;
  }

  const live = new Set(connected.map((d) => d.id));

  for (const device of devices) {
    const row = document.createElement('div');
    row.className = 'remote-device';
    row.innerHTML = '<span class="dot"></span><span class="name"></span>'
      + '<span class="when"></span><button class="forget">Remove</button>';
    row.querySelector('.name').textContent = device.name;
    row.querySelector('.when').textContent = live.has(device.id)
      ? 'connected now'
      : `last seen ${relative(device.lastSeen)}`;
    row.classList.toggle('state-ready', live.has(device.id));
    row.querySelector('.forget').addEventListener('click', async () => {
      await api.remote.forget(device.id);
      refreshRemote();
    });
    remoteDevices.appendChild(row);
  }
}

function paintCode(code) {
  clearInterval(codeTimer);
  codeTimer = null;

  if (!code) {
    remoteCode.hidden = true;
    return;
  }

  remoteCode.hidden = false;
  remoteCodeValue.textContent = code.code;

  // A code with no countdown on it is a code nobody knows has expired, and a
  // pairing that fails for that reason looks exactly like one that failed for
  // any other.
  const tick = () => {
    const left = code.expiresAt - Date.now();
    if (left <= 0) {
      remoteCodeNote.textContent = 'expired — ask for another';
      clearInterval(codeTimer);
      codeTimer = null;
      return;
    }
    const secs = Math.ceil(left / 1000);
    remoteCodeNote.textContent = `expires in ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  };
  tick();
  codeTimer = setInterval(tick, 1000);
}

$('remotepair').addEventListener('click', async () => {
  paintCode(await api.remote.newCode());
});

// The server coming up or going down, or a phone connecting — repaint if the
// panel that shows any of it happens to be open.
api.remote.onChanged(() => {
  if (setupOpen() && panel === 'phone') refreshRemote();
});

async function openSetup(state) {
  if (setupOpen()) return;

  const { configured: everSaved, config, suggested, env } = state || await api.getConfig();
  configured = everSaved;

  setupReturn = document.activeElement;
  setupProjectsError.textContent = '';
  setupBackupError.textContent = '';
  setupRemoteError.textContent = '';
  envLocked = env;

  // A first run has nothing saved to show, so the fields open on the guesses.
  setupProjects.value = everSaved ? config.projectsRoot : suggested.projectsRoot;
  setupBackupRoot.value = (everSaved && config.backupRoot) || suggested.backupRoot;
  setupBackup.checked = everSaved ? config.backupEnabled : Boolean(suggested.dropbox);
  paintBackupBox();

  // There is no answer here that does nothing, so this one opens on the saved
  // choice on a first run as much as on any other — normalised through the
  // table, so a config naming an agent this build has no row for still lands on
  // a checked button rather than on none.
  for (const radio of setupAgents) {
    radio.checked = radio.value === Agents.get(config.agent).id;
    radio.disabled = env.agent;
  }
  paintAgentNote();

  // Both of these are off until asked for, on a first run and on every run
  // after it, so there is nothing to guess at — they open on what was saved.
  setupRemote.checked = Boolean(config.remoteEnabled);
  setupRemotePort.value = String(config.remotePort || 7433);
  setupAutoStart.checked = Boolean(config.autoStart);
  for (const box of document.querySelectorAll('[data-display]')) {
    box.checked = config[box.dataset.display] !== false;
  }
  paintSensorSub();
  paintSensorSources();
  setupMinimised.checked = Boolean(config.startMinimised);
  paintRemoteBox();

  // Worth saying out loud, because "we found Dropbox and put your backups in
  // it" is otherwise something the app does to you silently.
  if (!everSaved && suggested.dropbox) {
    setupDropbox.textContent = 'Dropbox is on this machine, so backups are set to go there — '
      + 'they then sync off the machine too. Any other folder works just as well.';
    setupDropbox.hidden = false;
  } else {
    setupDropbox.hidden = true;
  }

  // A field the environment has taken over is shown, but not as something
  // editable — saving over it would have no effect and read as a bug.
  const locked = [
    env.projectsRoot && 'the projects folder',
    env.backupRoot && 'the backup folder',
    env.remotePort && 'the phone port',
    env.agent && 'the agent',
  ].filter(Boolean);
  setupProjects.disabled = env.projectsRoot;
  if (env.projectsRoot) setupProjects.value = config.projectsRoot;
  if (env.backupRoot) setupBackupRoot.value = config.backupRoot;
  setupEnvNote.hidden = locked.length === 0;
  setupEnvNote.textContent = locked.length
    ? `Set by an environment variable this session: ${locked.join(' and ')}. Clear it to edit here.`
    : '';

  setupTitle.textContent = everSaved ? 'Settings' : 'Set up Hangar';
  setupIntro.hidden = everSaved;
  setupSave.textContent = everSaved ? 'Save' : 'Start using Hangar';
  // Nothing to cancel back to on a first run — the app behind this is empty.
  setupCancel.hidden = !everSaved;

  setupTabs.hidden = !everSaved;
  showPanel(everSaved ? panel : 'projects', { firstRun: !everSaved });

  setup.hidden = false;
  (setupProjects.disabled ? setupSave : setupProjects).focus();
}

function closeSetup() {
  if (!setupOpen()) return;
  setup.hidden = true;

  // A pairing code lives for five minutes, and the panel showing it is now
  // shut. Anything still open when nobody is looking is a code that could be
  // used by someone who saw it over your shoulder, so it goes with the card.
  api.remote.cancelCode();
  paintCode(null);

  if (setupReturn && setupReturn.focus) setupReturn.focus();
  setupReturn = null;
}

async function browseFor(input, title) {
  if (input.disabled) return;
  const picked = await api.pickFolder(title, input.value);
  if (picked) input.value = picked;
}

// Where a rejected field lives, so a message about the phone port does not get
// printed under the projects folder on a panel nobody is looking at.
const ERROR_FIELDS = {
  projectsRoot: { panel: 'projects', line: () => setupProjectsError, focus: () => setupProjects },
  backupRoot: { panel: 'backups', line: () => setupBackupError, focus: () => setupBackupRoot },
  remotePort: { panel: 'phone', line: () => setupRemoteError, focus: () => setupRemotePort },
};

async function submitSetup() {
  setupProjectsError.textContent = '';
  setupBackupError.textContent = '';
  setupRemoteError.textContent = '';
  setupSave.disabled = true;

  let result;
  try {
    result = await api.saveConfig({
      projectsRoot: setupProjects.value,
      backupEnabled: setupBackup.checked,
      backupRoot: setupBackupRoot.value,
      remoteEnabled: setupRemote.checked,
      remotePort: Number(setupRemotePort.value),
      autoStart: setupAutoStart.checked,
      startMinimised: setupMinimised.checked,
      agent: chosenAgent(),
      ...displayChoices(),
    });
  } catch (err) {
    result = { ok: false, field: null, message: err.message };
  } finally {
    setupSave.disabled = false;
  }

  if (!result.ok) {
    const where = ERROR_FIELDS[result.field] || ERROR_FIELDS.projectsRoot;
    if (configured) showPanel(where.panel);
    where.line().textContent = result.message;
    where.focus().focus();
    return;
  }

  configured = true;
  $('agenttoggle').disabled = Boolean(envLocked.agent);
  const wantedPhone = result.config.remoteEnabled;
  await applySettings(result.config);

  // Turning phone access on and then having the card close on you leaves the
  // one thing you came here for — a pairing code — one click away on a panel
  // you have to find again. So the card stays up, showing what the server did.
  if (wantedPhone && panel === 'phone') {
    refreshRemote();
    return;
  }
  closeSetup();
}

/**
 * Take up the settings that were just saved without a restart.
 *
 * The projects root may have moved, so the sidebar is rebuilt from a fresh
 * listing rather than patched. Open terminals are left alone — they are running
 * shells in directories that still exist, and killing someone's work because
 * they changed a folder setting would be its own bug.
 */
async function applySettings(config) {
  backupsOn = config.backupEnabled;
  applyResourceSetting(config);
  const previousAgent = agent.id;
  // Before the sidebar is rebuilt below, since every project row's tooltip and
  // + button is named after this.
  setAgent(config.agent);
  // Clear the previous provider while the newly selected one is being read.
  if (previousAgent !== agent.id) {
    usageBox.hidden = true;
    setCapped(null, null);
  }
  refreshUsage();

  const { projects: found, root, ignored } = await api.listProjects();
  projects = found;
  projectsRoot = root || '';
  ignoredNames = ignored || [];
  renderSidebar();
  updateEmpty();

  if (backupsOn) sweepAllProjects();
}

setupSave.addEventListener('click', submitSetup);
setupCancel.addEventListener('click', closeSetup);
setupBackup.addEventListener('change', paintBackupBox);
for (const radio of setupAgents) radio.addEventListener('change', paintAgentNote);
setupRemote.addEventListener('change', paintRemoteBox);
$('setupprojectsbrowse').addEventListener('click', () => browseFor(setupProjects, 'Where your projects live'));
$('setupbackupbrowse').addEventListener('click', () => browseFor(setupBackupRoot, 'Where backups go'));
$('opensettings').addEventListener('click', () => openSetup());
$('opensettings2').addEventListener('click', () => openSetup());

$('agenttoggle').addEventListener('click', async () => {
  const toggle = $('agenttoggle');
  toggle.disabled = true;
  $('agenterror').hidden = true;
  try {
    const result = await api.setAgent(agent.id === 'claude' ? 'codex' : 'claude');
    if (!result.ok) throw new Error(result.message);
    await applySettings(result.config);
  } catch (err) {
    $('agenterror').textContent = err.message;
    $('agenterror').hidden = false;
  } finally {
    toggle.disabled = false;
  }
});

api.onConfigChanged((config) => applySettings(config));

// Same rule as the new-project modal: a click on the backdrop dismisses, but
// only once it has been answered at least once.
setup.addEventListener('mousedown', (e) => {
  if (e.target === setup && configured) closeSetup();
});

// ---------------------------------------------------------------------- boot

(async function init() {
  syncChrome();
  updateEmpty();

  const state = await api.getConfig();
  backupsOn = state.config.backupEnabled;
  applyResourceSetting(state.config);
  $('agenttoggle').disabled = !state.configured || state.env.agent;
  $('agenttoggle').title = state.env.agent ? 'Agent set by HANGAR_AGENT' : 'Switch agent for new terminals';
  setAgent(state.config.agent);

  // Nothing has been answered yet, so there is no projects root to list and no
  // point drawing an empty sidebar behind the card. The rest of boot happens in
  // applySettings once it is filled in.
  if (!state.configured) {
    await openSetup(state);
    refreshUsage();
    setInterval(refreshUsage, USAGE_TICK_MS);
    startSpark();
    return;
  }

  configured = true;
  await refreshProjects();

  // Terminals outlive this window now — it can be closed to the tray and
  // reopened, and a phone can start one while it is down. So the window is
  // built around whatever is already running rather than assuming an empty
  // list, and each pane is caught up on what it missed.
  try {
    for (const session of await api.listSessions()) await adoptSession(session);
  } catch (err) {
    console.error('Hangar: could not pick up the running terminals', err);
  }

  refreshUsage();
  setInterval(refreshUsage, USAGE_TICK_MS);
  startSpark();

  // Not awaited: the sweep runs behind whatever you do next, and every project
  // in it is skipped the moment a terminal starts working there.
  if (backupsOn) sweepAllProjects();
})();
