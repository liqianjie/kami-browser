// Typed MCP tools over the kami-agent/1 broker. No tool runs arbitrary page or local code,
// sends raw CDP, or reads local files.
import { conditionScript, textScript } from './page-scripts.mjs';
import { KEYS, ToolError, requireHttpUrl } from './session.mjs';

const MAX_TEXT = 10000;
const string = (description, extra = {}) => ({ type: 'string', description, ...extra });
const ref = string('Element ref such as "e3" from the latest page_snapshot.', { pattern: '^e[0-9]+$' });

function taskSummary(task) {
  if (!task) return { state: 'none' };
  const { spaceId, name, state, epoch, url, reused } = task;
  return Object.fromEntries(Object.entries({ spaceId, name, state, epoch, url, reused }).filter(([, value]) => value !== undefined));
}

function formatSnapshot(snapshot) {
  const lines = [`snapshot ${snapshot.snapshotId} · ${snapshot.url}`, `title: ${snapshot.title}`, ''];
  snapshot.elements.forEach((element, index) => {
    const parts = [`[e${index + 1}]`, element.role, JSON.stringify(element.name)];
    if (element.value !== undefined && element.value !== '') parts.push(`value=${JSON.stringify(element.value)}`);
    if (element.checked !== undefined) parts.push(element.checked ? 'checked' : 'unchecked');
    if (element.disabled) parts.push('disabled');
    lines.push(parts.join(' '));
  });
  if (snapshot.totalElements > snapshot.elements.length) {
    lines.push(`(showing ${snapshot.elements.length} of ${snapshot.totalElements} interactive elements; scroll and snapshot again for more)`);
  }
  lines.push('', `--- page text${snapshot.textTruncated ? ' (truncated)' : ''} ---`, snapshot.text);
  return lines.join('\n');
}

export const TOOLS = [
  {
    name: 'environments_list',
    description: 'List KamiBrowser environments (accounts). Each environment is a separate browser profile with its own cookies and sign-ins, its own browser fingerprint (timezone, language, hardware, screen, canvas) and its own proxy. Use one environment per account; tasks in the same environment share its sign-ins with each other and with the user\'s own tabs. Closed environments open automatically when a task starts in them.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) {
      const environments = (await session.environments()).map(({ endpoint, ...environment }) => environment);
      return { environments, default: 'Default' };
    },
  },
  {
    name: 'environment_templates',
    description: 'List the identity templates an environment can use (timezone, locale and languages; hardware and screen follow from a per-environment seed).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) { return { templates: await session.withAdmin((agent) => agent.environmentTemplates()) }; },
  },
  {
    name: 'environment_create',
    description: 'Create a new environment for another account: its own cookies, sign-ins, fingerprint and optional proxy. Only create one when the user asked for a separate account or environment. Proxies with a username and password must be set by the user in KamiBrowser (环境管理). If the result has environment.regionWarning, the proxy exits in a different country than the template; tell the user its message and let them decide.',
    inputSchema: { type: 'object', required: ['name'], additionalProperties: false, properties: {
      name: string('Environment name shown to the user, for example the account it holds.', { maxLength: 64 }),
      template: string('Template id from environment_templates; default host-native (no fingerprint override).', { maxLength: 64, pattern: '^[a-z0-9-]{1,64}$' }),
      proxy: string('Optional proxy without credentials: http://, https:// or socks5://host:port.', { maxLength: 300 }),
    } },
    async run(session, { name, template, proxy }) {
      const environment = await session.withAdmin((agent) => agent.createEnvironment(name, {
        ...(template ? { templateId: template } : {}), ...(proxy ? { proxy } : {}) }));
      return { environment };
    },
  },
  {
    name: 'environment_open',
    description: 'Open an environment in KamiBrowser (a window in that profile) so tasks and the user can use it. task_start does this automatically.',
    inputSchema: { type: 'object', required: ['environment'], additionalProperties: false, properties: {
      environment: string('Environment id from environments_list.', { maxLength: 64, pattern: '^[A-Za-z0-9 _-]{1,64}$' }),
    } },
    async run(session, { environment }) { return { environment: await session.openEnvironment(environment) }; },
  },
  {
    name: 'task_list',
    description: 'List the tasks this session runs, one per Space, with their environment and state. Page and task tools act on the selected task unless given a spaceId.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) { return { tasks: session.tasks() }; },
  },
  {
    name: 'task_start',
    description: 'Start a task in the given environment (account) at an http(s) URL and wait (up to 15 s) until the page has loaded its document; pageReady says whether it did. By default KamiBrowser automatically claims and reuses any unoccupied background Space in that environment (preferring one already on the same URL or origin) instead of opening duplicate windows, while never touching the currently displayed Space; pass reuse: false to force a brand-new Space. Start one task per environment to work with several accounts at once; the new task becomes selected, and page tools take spaceId to act on another task. Tasks in the same environment share its sign-ins (also with other agents and the user), so do not sign out or clear site data without asking the user.',
    inputSchema: { type: 'object', required: ['name', 'url'], additionalProperties: false, properties: {
      name: string('Short task name shown to the user.', { maxLength: 80 }),
      url: string('http or https URL to open.', { maxLength: 2048 }),
      environment: string('Environment id from environments_list; defaults to the Default environment. A closed environment is opened first.', { maxLength: 64, pattern: '^[A-Za-z0-9 _-]{1,64}$' }),
      reuse: { type: 'boolean', default: true, description: 'Reuse an unoccupied background Space in the same environment when available instead of opening a new window.' },
    } },
    async run(session, { name, url, environment, reuse }) {
      const { pageReady, ...task } = await session.start({ name, url, environment, reuse });
      return { task: taskSummary(task), environment: environment ?? 'Default', tasks: session.tasks().length, pageReady, reused: task.reused === true };
    },
  },
  {
    name: 'task_status',
    description: 'Show the current task state: running, waiting_user (the user has control), completed, stopped or interrupted.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) {
      if (!session.task) return { task: taskSummary(null) };
      const status = await session.agent.status();
      return { task: taskSummary({ ...session.task, ...status }) };
    },
  },
  {
    name: 'task_handoff',
    description: 'Give control to the user, for example to sign in, solve a challenge or confirm a payment. Explain in your reply what the user should do, then call task_wait_for_user.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(session) { session.requireRunning(); return { task: taskSummary(await session.agent.handOff()) }; },
  },
  {
    name: 'task_wait_for_user',
    description: 'Wait until the user hands control back in KamiBrowser (or the task ends). Take a new snapshot afterwards; earlier refs are invalid.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 600, default: 300, description: 'How long to wait.' },
    } },
    async run(session, { timeoutSeconds = 300 }) {
      const agent = session.requireTask();
      let timer;
      try {
        await Promise.race([
          agent.waitForResume(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new ToolError(`The user has not handed control back after ${timeoutSeconds} s.`, 'WAIT_TIMEOUT')), timeoutSeconds * 1000); }),
        ]);
      } finally { clearTimeout(timer); }
      session.snapshot = null;
      return { task: taskSummary(agent.task) };
    },
  },
  {
    name: 'task_finish',
    description: 'Mark the task completed. By default the Space and its pages stay open for the user; pass close: true to close the Space when nothing in it needs the user.',
    inputSchema: { type: 'object', properties: {
      close: { type: 'boolean', description: 'Close the Space after completing the task (the page may still ask to confirm leaving).' },
    }, additionalProperties: false },
    async run(session, { close = false } = {}) { session.requireRunning(); const task = await session.agent.finish({ close }); session.release(); return { task: taskSummary(task), selected: session.current, ...(close ? { closed: task.closed === true } : {}) }; },
  },
  {
    name: 'task_stop',
    description: 'Stop the task and revoke agent control.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(session) { session.requireTask(); const task = await session.agent.stop(); session.release(); return { task: taskSummary(task), selected: session.current }; },
  },
  {
    name: 'page_navigate',
    description: 'Navigate the task page to an http(s) URL and wait (up to 15 s) until the new page has loaded its document; pageReady says whether it did. Use page_wait for content that appears later.',
    inputSchema: { type: 'object', required: ['url'], additionalProperties: false, properties: { url: string('http or https URL.', { maxLength: 2048 }) } },
    async run(session, { url }) {
      const href = requireHttpUrl(url);
      const previous = await session.currentDocument();
      await session.requireRunning().navigate(href);
      session.snapshot = null;
      return { navigated: href, pageReady: await session.waitReady(15000, previous) };
    },
  },
  {
    name: 'page_snapshot',
    description: 'Describe the task page: URL, title, visible interactive elements with refs (e1, e2, ...) and page text. Refs are valid until the page changes; take a new snapshot after navigation or when an action reports a stale ref.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      maxElements: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
      maxText: { type: 'integer', minimum: 0, maximum: 20000, default: 6000 },
    } },
    annotations: { readOnlyHint: true },
    async run(session, { maxElements, maxText }) {
      const snapshot = await session.takeSnapshot({ maxElements, maxText });
      return { $text: formatSnapshot(snapshot), snapshotId: snapshot.snapshotId, documentEpoch: snapshot.documentEpoch, url: snapshot.url,
        title: snapshot.title, refs: snapshot.elements.length, totalElements: snapshot.totalElements, textTruncated: snapshot.textTruncated, backend: snapshot.backend };
    },
  },
  {
    name: 'page_click',
    description: 'Click an element by ref with real mouse events: the pointer moves to it along a human-like path (wheeling it into view first if needed). A click only proves the event was delivered; verify the result with page_wait or page_snapshot.',
    inputSchema: { type: 'object', required: ['ref'], additionalProperties: false, properties: { ref } },
    async run(session, { ref: id }) {
      const { dialogOpened } = await session.click(id);
      return { clicked: id, dialogOpened, ...(dialogOpened ? { note:'A JavaScript dialog opened; read it with dialog_get and answer it with dialog_handle.' } : {}) };
    },
  },
  {
    name: 'page_type',
    description: 'Replace the contents of a text field by ref: click into it, select its text with the keyboard and type key by key (very long text is entered at once, like a paste). Optionally press Enter afterwards.',
    inputSchema: { type: 'object', required: ['ref', 'text'], additionalProperties: false, properties: {
      ref, text: string('Text to enter.', { maxLength: MAX_TEXT }), submit: { type: 'boolean', default: false, description: 'Press Enter after typing.' },
    } },
    async run(session, { ref: id, text, submit = false }) {
      if (text.length > MAX_TEXT) throw new ToolError(`Text exceeds ${MAX_TEXT} characters.`, 'INPUT_TOO_LARGE');
      let { dialogOpened } = await session.type(id, text);
      if (submit && !dialogOpened) ({ dialogOpened } = await session.press('Enter'));
      return { typed: id, characters: text.length, submitted: submit, dialogOpened };
    },
  },
  {
    name: 'page_press_key',
    description: 'Press one key in the task page with a real keyboard event.',
    inputSchema: { type: 'object', required: ['key'], additionalProperties: false, properties: { key: { type: 'string', enum: Object.keys(KEYS) } } },
    async run(session, { key }) { const { dialogOpened } = await session.press(key); return { pressed: key, dialogOpened }; },
  },
  {
    name: 'page_scroll',
    description: 'Scroll the task page with mouse-wheel input, roughly a screen at a time.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], default: 'down' },
      amount: { type: 'number', minimum: 0.1, maximum: 10, default: 1, description: 'Screens to scroll.' },
    } },
    async run(session, { direction = 'down', amount = 1 }) { return session.scroll({ direction, amount }); },
  },
  {
    name: 'page_wait',
    description: 'Wait until the page shows some text, matches a CSS selector, or has a URL containing a string. All given conditions must hold.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      text: string('Visible text to wait for.', { maxLength: 500 }),
      selector: string('CSS selector that must match an element.', { maxLength: 500 }),
      urlIncludes: string('Substring the page URL must contain.', { maxLength: 500 }),
      timeoutSeconds: { type: 'number', minimum: 0.1, maximum: 60, default: 10 },
    } },
    annotations: { readOnlyHint: true },
    async run(session, { text, selector, urlIncludes, timeoutSeconds = 10 }) {
      if (text == null && selector == null && urlIncludes == null) throw new ToolError('Give text, selector or urlIncludes.', 'INVALID_ARGUMENT');
      const expression = conditionScript({ text, selector, urlIncludes });
      const deadline = Date.now() + timeoutSeconds * 1000;
      for (;;) {
        try { if (await session.evaluate(expression)) return { matched: true }; }
        catch (error) { if (error.code !== 'PAGE_NOT_READY') throw error; }
        if (Date.now() >= deadline) throw new ToolError(`Condition not met after ${timeoutSeconds} s.`, 'WAIT_TIMEOUT');
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    },
  },
  {
    name: 'page_read_text',
    description: 'Read the visible text of the task page.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { maxText: { type: 'integer', minimum: 1, maximum: 100000, default: 20000 } } },
    annotations: { readOnlyHint: true },
    async run(session, { maxText }) { return session.evaluate(textScript({ maxText })); },
  },
  {
    name: 'tabs_list',
    description: 'List the tabs of the task Space, including tabs the page opened. Page tools act on the active tab.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) { return { tabs: await session.call('tabs') }; },
  },
  {
    name: 'tabs_activate',
    description: 'Make another tab of the task Space active so page tools act on it. Take a new page_snapshot afterwards.',
    inputSchema: { type: 'object', required: ['index'], additionalProperties: false, properties: { index: { type: 'integer', minimum: 0, maximum: 500 } } },
    async run(session, { index }) { await session.call('activateTab', index); session.snapshot = null; return { active: index }; },
  },
  {
    name: 'dialog_get',
    description: 'Show the JavaScript dialog (alert, confirm, prompt, beforeunload) open on the active tab, if any.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) { const dialog = await session.call('dialog'); return { open: Boolean(dialog), dialog }; },
  },
  {
    name: 'dialog_handle',
    description: 'Accept or dismiss the open JavaScript dialog; for a prompt, optionally give its text. Do not accept dialogs that confirm payments, deletions or publishing without the user\'s explicit request.',
    inputSchema: { type: 'object', required: ['accept'], additionalProperties: false, properties: {
      accept: { type: 'boolean' }, promptText: string('Text for a prompt dialog.', { maxLength: 10000 }),
    } },
    async run(session, { accept, promptText }) { await session.call('handleDialog', { accept, promptText }); session.snapshot = null; return { accepted: accept }; },
  },
  {
    name: 'downloads_list',
    description: 'List downloads started from this task Space since the task began, with file name, state and size. Files are saved where the user\'s browser saves downloads.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) { return { downloads: await session.call('downloads') }; },
  },
  {
    name: 'page_screenshot',
    description: 'Capture a PNG screenshot of the task page viewport.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) {
      const png = await session.call('screenshot');
      return { $image: { data: png.toString('base64'), mimeType: 'image/png' }, bytes: png.length };
    },
  },
  {
    name: 'otp_totp_list',
    description: 'List TOTP 2FA entries configured in the current task environment (never returns secrets).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(session) {
      const res = await session.requireTask().otpTotpList({ spaceId: session.task.spaceId });
      return { items: res.items ?? [] };
    },
  },
  {
    name: 'otp_totp_code',
    description: 'Generate a live TOTP verification code for an entry permitted for agent access, and optionally autofill it into the active page.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      id: string('Exact TOTP entry id from otp_totp_list.', { maxLength: 128 }),
      query: string('Match label, issuer, or account.', { maxLength: 128 }),
      fill: { type: 'boolean', default: false, description: 'Autofill the code into the active page.' },
    } },
    async run(session, { id, query, fill = false }) {
      const params = { ...(id ? { id } : {}), ...(query ? { query } : {}) };
      if (fill) {
        const res = await session.requireRunning().otpFill({ source: 'totp', ...params });
        return { filled: true, mode: res.mode, code: res.code, length: res.length };
      }
      const res = await session.requireTask().otpTotpCode({ spaceId: session.task.spaceId, ...params });
      return { id: res.id, label: res.label, code: res.code, remainingSeconds: res.remainingSeconds, period: res.period };
    },
  },
  {
    name: 'otp_email_fetch',
    description: 'Read the latest verification code from the configured Email OTP source, and optionally autofill it into the active page.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      keyword: string('Optional keyword to prioritize matching codes.', { maxLength: 128 }),
      notBeforeMs: { type: 'number', minimum: 0, description: 'Only consider messages at or after this Unix ms timestamp.' },
      fill: { type: 'boolean', default: false, description: 'Autofill the code into the active page.' },
    } },
    async run(session, { keyword, notBeforeMs, fill = false }) {
      const params = { ...(keyword ? { keyword } : {}), ...(notBeforeMs !== undefined ? { notBeforeMs } : {}) };
      if (fill) {
        const res = await session.requireRunning().otpFill({ source: 'email', ...params });
        return { filled: true, mode: res.mode, code: res.code, length: res.length };
      }
      const res = await session.requireTask().otpEmailFetch({ spaceId: session.task.spaceId, ...params });
      return { code: res.code, source: res.source, candidates: res.candidates ?? [], ...(res.tabTitle ? { tabTitle: res.tabTitle } : {}) };
    },
  },
  {
    name: 'otp_sms_fetch',
    description: 'Read the latest verification code from the configured SMS OTP gateway, and optionally autofill it into the active page.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      keyword: string('Optional keyword to prioritize matching codes.', { maxLength: 128 }),
      phone: string('Optional phone number override.', { maxLength: 64 }),
      notBeforeMs: { type: 'number', minimum: 0, description: 'Only consider messages at or after this Unix ms timestamp.' },
      fill: { type: 'boolean', default: false, description: 'Autofill the code into the active page.' },
    } },
    async run(session, { keyword, phone, notBeforeMs, fill = false }) {
      const params = {
        ...(keyword ? { keyword } : {}),
        ...(phone ? { phone } : {}),
        ...(notBeforeMs !== undefined ? { notBeforeMs } : {}),
      };
      if (fill) {
        const res = await session.requireRunning().otpFill({ source: 'sms', ...params });
        return { filled: true, mode: res.mode, code: res.code, length: res.length };
      }
      const res = await session.requireTask().otpSmsFetch({ spaceId: session.task.spaceId, ...params });
      return { code: res.code, source: res.source, candidates: res.candidates ?? [], ...(res.to ? { to: res.to } : {}) };
    },
  },
];

// Task and page tools act on the selected task, or on the one named by spaceId.
const TASK_SCOPED = /^(task_(status|handoff|wait_for_user|finish|stop)|page_|tabs_|dialog_|downloads_|otp_)/;
for (const tool of TOOLS) {
  if (!TASK_SCOPED.test(tool.name)) continue;
  tool.taskScoped = true;
  tool.inputSchema.properties = { ...tool.inputSchema.properties,
    spaceId: { type: 'integer', minimum: 0, description: 'Task to act on, from task_start or task_list; default the selected task.' } };
}

export const TOOL_INDEX = new Map(TOOLS.map((tool) => [tool.name, tool]));
