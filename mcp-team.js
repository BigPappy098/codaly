#!/usr/bin/env node
// Minimal stdio MCP server that gives each Claude Code agent its "team" tools.
// It talks back to the Codaly orchestrator over localhost HTTP.
import readline from 'node:readline';

const URL_BASE = process.env.RELAY_URL;
const TOKEN = process.env.RELAY_TOKEN;
const AGENT = process.env.RELAY_AGENT_ID;

async function call(path, body, method = 'POST') {
  const res = await fetch(URL_BASE + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-relay-token': TOKEN, 'x-relay-agent': AGENT },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(id) {
  for (;;) {
    const a = await call(`/internal/approvals/${id}`, null, 'GET');
    if (a.status !== 'pending') return a;
    await sleep(1500);
  }
}

const TOOLS = [
  {
    name: 'list_agents',
    description: 'List every agent on your team: id, name, role, status, kind and who manages them.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_agent',
    description:
      'Create a new agent on the team. Use kind "standing" for a long-lived specialist you will reuse, or "oneoff" for a single job (it retires automatically when done). The new agent reports to you. Returns its id.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short name, e.g. "Inbox", "Researcher".' },
        role: { type: 'string', description: 'One-line job description.' },
        instructions: { type: 'string', description: 'Detailed standing instructions: goals, style, boundaries.' },
        icon: { type: 'string', description: 'A single emoji for the dashboard.' },
        model: { type: 'string', description: 'A model id from the "Models available" list in your instructions (e.g. "sonnet"). ' +  'Default per the user\'s settings. haiku: simple/fast jobs. sonnet: most work. opus: hard reasoning. fable: the most capable, for the hardest work (falls back automatically when its allowance runs out).' },
        kind: { type: 'string', enum: ['standing', 'oneoff'] },
        connectors: { type: 'array', items: { type: 'string' }, description: 'Connector ids from your CONNECTORS list this agent may use (e.g. Gmail). Only what its job needs.' },
        computer: { type: 'string', enum: ['light', 'desktop', 'host', 'cloud'], description: 'light (default): its own sandboxed Linux computer with a headless browser; cheap on memory; best for web, research and code. desktop: the same plus a full desktop the user can watch and take over; only for GUI apps or when the user must log in. host: works directly on the user\'s real machine and files; only when the job needs them. cloud (only if the user set up cloud workers): runs on Anthropic\'s cloud for heavy self-contained jobs; retires itself when done.' },
      },
      required: ['name', 'role'],
    },
  },
  {
    name: 'delegate_task',
    description:
      'Assign a task to another agent. This is asynchronous: it returns immediately, and the result comes back to you as a new message when the agent finishes. After delegating, end your turn unless you have other work.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string' },
        title: { type: 'string', description: 'Short task title for the board.' },
        task: { type: 'string', description: 'Full, self-contained instructions. The other agent cannot see your conversation.' },
      },
      required: ['agent_id', 'task'],
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the human owner a question and wait for their answer. Use for decisions, missing info or anything sensitive. For a password, API key or other secret set secret: true. The user gets a hidden field and the answer is never saved in the chat. Use it right away and never write it to files, logs or messages.',
    inputSchema: { type: 'object', properties: { question: { type: 'string' }, secret: { type: 'boolean', description: 'true when asking for a password, key or other secret' } }, required: ['question'] },
  },
  {
    name: 'retire_agent',
    description: 'Retire an agent you created (or any agent, if you are the Chief) when it is no longer needed.',
    inputSchema: { type: 'object', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] },
  },
  {
    name: 'schedule_task',
    description: 'Schedule a recurring or future task for yourself or a teammate. Give exactly one of every_minutes, daily_at, or once_at.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Defaults to yourself.' },
        task: { type: 'string', description: 'Self-contained instructions to run each time.' },
        every_minutes: { type: 'number', description: 'Repeat interval, minimum 5.' },
        daily_at: { type: 'string', description: 'Local time "HH:MM" (24h), runs every day.' },
        once_at: { type: 'string', description: 'ISO date-time to run once.' },
      },
      required: ['task'],
    },
  },
  { name: 'list_schedules', description: 'List scheduled tasks.', inputSchema: { type: 'object', properties: {} } },
  { name: 'cancel_schedule', description: 'Cancel a scheduled task by id.', inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } },
  {
    name: 'share_file',
    description: 'Share a deliverable file (report, spreadsheet, image, PDF, web page, code) so it shows up as a card in the chat of whoever asked for this work, up to the user. Use it for every finished file you produce.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Path to the file (on your computer, or in your workspace / the shared folder).' }, title: { type: 'string', description: 'Optional short caption.' } }, required: ['path'] },
  },
  { name: 'list_workflows', description: 'List the other workflows (separate teams) your workflow is bridged to and can send work to.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'message_workflow',
    description: 'Chief only: hand a task to the Chief of another workflow you are bridged to. Asynchronous: the result comes back to you as a new message.',
    inputSchema: { type: 'object', properties: { workflow_id: { type: 'string' }, title: { type: 'string' }, task: { type: 'string', description: 'Self-contained instructions.' } }, required: ['workflow_id', 'task'] },
  },
  {
    name: 'approve',
    description: 'Internal permission gate. Not for direct use.',
    inputSchema: {
      type: 'object',
      properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
      required: ['tool_name'],
    },
  },
];

async function runTool(name, args) {
  switch (name) {
    case 'list_agents': {
      const { agents } = await call('/internal/agents', null, 'GET');
      return agents
        .map((a) => `- ${a.id} | ${a.icon} ${a.name} | ${a.role} | ${a.kind} | status: ${a.status} | computer: ${a.workstation} | manager: ${a.parent_id || 'user'} | model: ${a.model}`)
        .join('\n') || 'No agents.';
    }
    case 'create_agent': {
      const { agent } = await call('/internal/agents', args);
      return `Created agent "${agent.name}" with id ${agent.id}. Use delegate_task to give it work.`;
    }
    case 'delegate_task': {
      const { task } = await call('/internal/delegate', args);
      return `Task #${task.id} queued for ${args.agent_id}. Its result will arrive as a new message to you. End your turn now if there is nothing else to do.`;
    }
    case 'schedule_task': {
      const { schedule } = await call('/internal/schedules', args);
      return `Scheduled #${schedule.id} for ${schedule.agent_id}: next run ${new Date(schedule.next_run).toString()}.`;
    }
    case 'list_schedules': {
      const { schedules } = await call('/internal/schedules', null, 'GET');
      return schedules.map((x) => `#${x.id} → ${x.agent_id} | ${x.label} | next ${new Date(x.next_run).toString()} | ${x.task.slice(0, 120)}`).join('\n') || 'No schedules.';
    }
    case 'cancel_schedule': {
      await call(`/internal/schedules/${args.id}/cancel`, {});
      return `Schedule #${args.id} cancelled.`;
    }
    case 'share_file': {
      const r = await call('/internal/share_file', args);
      return r.note;
    }
    case 'list_workflows': {
      const { workflows } = await call('/internal/workflows', null, 'GET');
      return workflows.map((w) => `- ${w.id} | ${w.icon} ${w.name}`).join('\n') || 'No bridges: your workflow works alone.';
    }
    case 'message_workflow': {
      const { task } = await call('/internal/message_workflow', args);
      return `Task #${task.id} sent across the bridge. The result will arrive as a new message to you. End your turn now if there is nothing else to do.`;
    }
    case 'retire_agent': {
      await call('/internal/retire', args);
      return `Agent ${args.agent_id} retired.`;
    }
    case 'ask_user': {
      const { id } = await call('/internal/approvals', { kind: 'question', tool: 'ask_user', input: { question: args.question, ...(args.secret ? { secret: true } : {}) } });
      const a = await waitFor(id);
      return a.status === 'answered' ? `The user answered: ${a.answer}` : 'The user dismissed the question without answering.';
    }
    case 'approve': {
      const { id, status } = await call('/internal/approvals', { kind: 'permission', tool: args.tool_name, input: args.input || {} });
      const a = status === 'pending' ? await waitFor(id) : { status };
      if (a.status === 'allowed') return JSON.stringify({ behavior: 'allow', updatedInput: args.input || {} });
      return JSON.stringify({ behavior: 'deny', message: a.answer ? `The user denied this: ${a.answer}` : 'The user denied this action.' });
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'relay-team', version: '0.1.0' },
      } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try {
        const text = await runTool(params.name, params.arguments || {});
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true } });
      }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
});
