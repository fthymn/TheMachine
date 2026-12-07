/**
 * The operator console.
 *
 * One module, no framework, no build step: the server is the only thing
 * that has to be running. That is a deliberate constraint rather than
 * minimalism for its own sake — this project's runtime dependencies are
 * exactly `express`, `cors` and `dotenv`, enforced by a test, and a
 * bundler would be the first crack in that.
 *
 * Rendering is full-redraw on a state change, except for the live
 * streaming turn, which appends text to one node. At fifty messages a
 * room that is simpler than diffing and fast enough to be invisible;
 * the streaming case is the one place where redrawing would be visible,
 * so it is the one place that is incremental.
 */

import { api, ApiError, getToken, setToken, openStream, fetchClip, revokeClip } from './api.js';

const main = document.getElementById('main');
const facts = document.getElementById('facts');
const floorBar = document.getElementById('floor');

/** Everything the interface draws from. */
const state = {
  booted: false,
  token: getToken(),
  health: null,
  runtimes: [],
  projects: [],
  agents: [],
  projectId: null,
  workspace: null,
  messages: [],
  /** The turn currently streaming, if any: { agentName, text, failed }. */
  live: null,
  /** Clip urls by message id, as they arrive on the stream. */
  clips: new Map(),
  /**
   * Turns that produced no message: failures and skips.
   *
   * These need their own list because they are the one thing in a
   * dispatch with no `RoomMessage` behind them — nothing arrives on
   * `message.created`, so an interface that renders only the transcript
   * shows the operator a room where an agent simply never answered. A
   * 429 from a provider and an agent choosing to stay silent look
   * identical, which is the worst possible reading.
   */
  quiet: [],
  fault: null,
  busy: false,
};

let stream = null;
let playing = null; // { audio, objectUrl }

/* ------------------------------------------------------------------ helpers */

/**
 * Builds an element.
 *
 * `children` is FLATTENED, and that is not a nicety: several callers
 * pass an array of blocks inside the children array, and `append` on a
 * nested array stringifies it — the first run of this UI in a browser
 * rendered the entire transcript as the text
 * "[object HTMLElement],[object HTMLElement]". Nothing threw, and the
 * console was clean.
 */
const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of [children].flat(Infinity)) {
    if (child == null) continue;
    node.append(child);
  }
  return node;
};

/** A speaker's label, exactly as the backend renders it for the agents. */
function labelFor(message, workspace) {
  if (message.senderType === 'system') return '[System]';
  if (message.senderType === 'human') return 'Operator (Human)';

  const agent = workspace?.team?.agents?.find((a) => a.id === message.senderId);
  if (!agent) return `Participant ${message.senderId}`;
  return agent.title ? `${agent.name} (${agent.title})` : agent.name;
}

function describeFault(err) {
  if (err instanceof ApiError && err.status === 401) {
    return 'That token was refused. Check API_TOKEN in the server’s .env.';
  }
  if (err instanceof TypeError) {
    return 'No answer from the server. Is it still running?';
  }
  return err?.message || String(err);
}

async function run(work) {
  state.busy = true;
  state.fault = null;
  draw();
  try {
    await work();
  } catch (err) {
    state.fault = describeFault(err);
  } finally {
    state.busy = false;
    draw();
  }
}

/* ------------------------------------------------------------------ data */

async function boot() {
  // Health needs no token, so it answers the first question an operator
  // has — is the server there at all — before the token question.
  state.health = await api.health().catch(() => null);
  if (!state.token) return;

  const [runtimes, projects, agents] = await Promise.all([
    api.runtimes().catch(() => []),
    api.projects(),
    api.agents().catch(() => []),
  ]);
  state.runtimes = runtimes;
  state.projects = projects;
  state.agents = agents;

  if (projects.length === 1) await openProject(projects[0].id);
}

async function openProject(id) {
  state.projectId = id;
  state.workspace = await api.workspace(id);
  state.messages = state.workspace.room?.messageHistory ?? [];
  state.live = null;
  listen(id);
}

function listen(projectId) {
  stream?.close();
  stream = openStream(projectId, {
    onFrame: (frame) => {
      onFrame(frame);
      draw();
    },
    onError: () => {
      // The browser reconnects on its own; a transient drop is not worth
      // showing an operator, and the snapshot on reconnect resyncs.
    },
  });
}

function onFrame(frame) {
  switch (frame.type) {
    case 'turn.started':
      state.live = { agentId: frame.agentId, agentName: frame.agentName, text: '', failed: false };
      break;

    case 'turn.delta':
      if (state.live) state.live.text += frame.text;
      break;

    case 'turn.failed':
      note(frame.agentId, 'failed', frame.error);
      if (state.live?.agentId === frame.agentId) state.live = null;
      break;

    case 'turn.completed':
      // The message itself arrives as message.created; dropping the live
      // turn here would blank the text for a frame.
      break;

    case 'message.created':
      if (!state.messages.some((m) => m.id === frame.message.id)) {
        state.messages = [...state.messages, frame.message];
      }
      if (state.live && frame.message.senderId === state.live.agentId) state.live = null;
      break;

    case 'turn.speech':
      state.clips.set(frame.messageId, frame.url);
      break;

    case 'room.updated':
      if (state.workspace?.room) state.workspace.room = { ...state.workspace.room, ...frame.room };
      break;

    default:
      break; // a frame this UI does not use yet
  }
}

/**
 * Records a turn that produced no message, without duplicating it.
 *
 * The same failure arrives twice — once on the stream, once in the POST
 * response — so it is keyed on the agent and the text.
 */
function note(agentId, kind, text) {
  const agent = state.workspace?.team?.agents?.find((a) => a.id === agentId);
  const agentName = agent ? (agent.title ? `${agent.name} (${agent.title})` : agent.name) : agentId;
  if (state.quiet.some((q) => q.agentId === agentId && q.text === text)) return;
  state.quiet.push({ agentId, agentName, kind, text });
}

async function play(messageId) {
  const url = state.clips.get(messageId);
  if (!url) return;

  // One clip at a time, and the previous blob is revoked: an operator
  // leaving this open for an afternoon should not accumulate audio.
  if (playing) {
    playing.audio.pause();
    revokeClip(playing.objectUrl);
    playing = null;
  }

  const objectUrl = await fetchClip(url);
  const audio = new Audio(objectUrl);
  playing = { audio, objectUrl };
  audio.addEventListener('ended', () => {
    revokeClip(objectUrl);
    if (playing?.objectUrl === objectUrl) playing = null;
  });
  await audio.play();
}

/* ------------------------------------------------------------------ views */

function drawFacts() {
  if (!state.health) {
    facts.textContent = 'server unreachable';
    return;
  }
  const configured = state.runtimes.filter((r) => r.configured).map((r) => r.provider);
  const parts = [
    state.health.version ? `v${state.health.version}` : null,
    configured.length ? `${configured.join(', ')} ready` : 'no provider configured',
    state.agents.length ? `${state.agents.length} agents` : null,
  ].filter(Boolean);
  facts.textContent = parts.join('   ');
}

function tokenGate() {
  const field = el('input', {
    type: 'password',
    id: 'token',
    placeholder: 'API_TOKEN',
    autocomplete: 'off',
  });

  const submit = () => {
    const value = field.value.trim();
    if (!value) return;
    setToken(value);
    state.token = value;
    run(boot);
  };

  return el('section', { className: 'panel' }, [
    el('p', { className: 'panel__lead', textContent: 'This console needs the server’s token.' }),
    el('p', {
      className: 'hint',
      innerHTML:
        'It is <code>API_TOKEN</code> in the server’s <code>.env</code>. ' +
        'It is kept in this browser only.',
    }),
    el('div', { className: 'stack' }, [
      field,
      el('button', { textContent: 'Connect', onclick: submit }),
    ]),
    state.fault ? el('p', { className: 'fault', textContent: state.fault }) : null,
  ]);
}

function projectPicker() {
  const name = el('input', { type: 'text', placeholder: 'Project name' });
  const description = el('input', { type: 'text', placeholder: 'What is it for?' });

  const create = () =>
    run(async () => {
      const project = await api.createProject({
        name: name.value.trim() || 'Untitled project',
        description: description.value.trim() || 'No description yet.',
      });
      state.projects = await api.projects();
      await openProject(project.id);
    });

  return el('section', { className: 'panel' }, [
    el('p', { className: 'panel__lead', textContent: 'Pick a project, or start one.' }),
    state.projects.length
      ? el(
          'ul',
          { className: 'rows' },
          state.projects.map((project) =>
            el('li', {}, [
              el('span', { className: 'rows__name' }, [
                project.name,
                el('span', { className: 'rows__sub', textContent: project.description }),
              ]),
              el('button', {
                className: 'quiet',
                textContent: 'Open',
                onclick: () => run(() => openProject(project.id)),
              }),
            ]),
          ),
        )
      : el('p', { className: 'hint', textContent: 'No projects yet.' }),
    el('div', { className: 'stack' }, [
      name,
      description,
      el('button', { textContent: 'Create project', onclick: create }),
    ]),
    state.fault ? el('p', { className: 'fault', textContent: state.fault }) : null,
  ]);
}

function teamPicker() {
  const chosen = new Set();
  const rows = state.agents.map((agent) =>
    el('li', {}, [
      el('label', { className: 'pick' }, [
        el('input', {
          type: 'checkbox',
          onchange: (event) => {
            if (event.target.checked) chosen.add(agent.id);
            else chosen.delete(agent.id);
          },
        }),
        el('span', { className: 'rows__name' }, [
          agent.name,
          el('span', {
            className: 'rows__sub',
            textContent: [agent.title, agent.runtime].filter(Boolean).join(' — '),
          }),
        ]),
      ]),
    ]),
  );

  const assign = () =>
    run(async () => {
      if (chosen.size === 0) throw new Error('Choose at least one agent for the room.');
      await api.assignTeam(state.projectId, { agentIds: [...chosen] });
      await openProject(state.projectId);
    });

  return el('section', { className: 'panel' }, [
    el('p', {
      className: 'panel__lead',
      textContent: `${state.workspace.project.name} has no team yet.`,
    }),
    el('p', {
      className: 'hint',
      textContent: 'Agents you choose share one room and can address each other by name.',
    }),
    el('ul', { className: 'rows' }, rows),
    el('div', { className: 'stack' }, [
      el('button', { textContent: 'Assign team', onclick: assign }),
    ]),
    state.fault ? el('p', { className: 'fault', textContent: state.fault }) : null,
  ]);
}

function transcript() {
  const blocks = state.messages.map((message) => {
    const label = labelFor(message, state.workspace);
    const clip = state.clips.get(message.id);
    const kind =
      message.senderType === 'human'
        ? 'human'
        : message.senderType === 'system'
          ? 'system'
          : 'agent';

    return el('article', { className: 'turn' }, [
      el('p', { className: `turn__label turn__label--${kind}`, textContent: `${label}:` }),
      el('p', { className: 'turn__body', textContent: message.content }),
      clip
        ? el('p', { className: 'turn__meta' }, [
            el('button', {
              textContent: 'Play',
              onclick: () => run(() => play(message.id)),
            }),
          ])
        : null,
    ]);
  });

  for (const q of state.quiet) {
    blocks.push(
      el('article', { className: 'turn' }, [
        el('p', {
          className: 'turn__label turn__label--failed',
          textContent: `${q.agentName}: ${q.kind}`,
        }),
        el('p', { className: 'turn__body', textContent: q.text }),
      ]),
    );
  }

  if (state.live) {
    blocks.push(
      el('article', { className: 'turn turn--live' }, [
        el('p', {
          className: `turn__label turn__label--${state.live.failed ? 'failed' : 'agent'}`,
          textContent: `${state.live.agentName}:`,
        }),
        el('p', {
          className: `turn__body${state.live.failed ? '' : ' caret'}`,
          textContent: state.live.text,
        }),
      ]),
    );
  }

  return el('section', { className: 'room' }, [
    blocks.length
      ? blocks
      : el('p', {
          className: 'hint',
          textContent: 'The room is empty. Say something and the team answers.',
        }),
    state.fault ? el('p', { className: 'fault', textContent: state.fault }) : null,
  ]);
}

function composer() {
  const box = el('textarea', {
    rows: 1,
    placeholder: 'Say something to the room. @name directs it at one agent.',
  });
  box.addEventListener('input', () => {
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight, 144)}px`;
  });

  const send = () => {
    const content = box.value.trim();
    if (!content || state.busy) return;
    box.value = '';
    box.style.height = 'auto';
    run(async () => {
      const result = await api.postMessage(state.projectId, { content });
      // The stream usually delivers these first; merging covers the case
      // where the POST returns before the frames arrive.
      for (const message of [result.inbound, ...result.turns.map((t) => t.message)]) {
        if (message && !state.messages.some((m) => m.id === message.id)) {
          state.messages = [...state.messages, message];
        }
      }
      for (const turn of result.turns) {
        if (turn.speech?.url && turn.message) state.clips.set(turn.message.id, turn.speech.url);
        if (turn.status === 'failed') note(turn.agentId, 'failed', turn.error || 'no reason given');
        if (turn.status === 'skipped') {
          note(
            turn.agentId,
            'skipped',
            'did not get a turn: the dispatch hit its per-message cap',
          );
        }
      }
      state.live = null;
    });
  };

  // Enter sends, Shift+Enter breaks the line: an operator writing one
  // line at a time should not have to reach for a button.
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  });

  return el('div', { className: 'composer' }, [
    el('div', { className: 'composer__inner' }, [
      box,
      el('button', { textContent: state.busy ? 'Sending' : 'Send', disabled: state.busy, onclick: send }),
    ]),
  ]);
}

/* ------------------------------------------------------------------ draw */

function draw() {
  drawFacts();

  floorBar.textContent = state.live ? `${state.live.agentName} has the floor` : '';

  main.replaceChildren();
  document.querySelector('.composer')?.remove();

  if (!state.token) {
    main.append(tokenGate());
    return;
  }
  if (!state.projectId || !state.workspace) {
    main.append(projectPicker());
    return;
  }
  if (!state.workspace.team) {
    main.append(teamPicker());
    return;
  }

  main.append(transcript());
  document.body.append(composer());

  // Keep the newest turn in view, unless the operator has scrolled up to
  // read: following the stream against their scroll is the rudest thing
  // a console can do.
  const nearBottom = window.innerHeight + window.scrollY > document.body.offsetHeight - 240;
  if (nearBottom) window.scrollTo({ top: document.body.scrollHeight });
}

/* ------------------------------------------------------------------ start */

run(async () => {
  await boot();
  state.booted = true;
});
