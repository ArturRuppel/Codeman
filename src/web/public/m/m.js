/**
 * Codeman mobile chat client (/m/): conversation list, chat, composer and approval cards over
 * Codeman's own API. The agents keep running in their tmux panes; this page reads their
 * transcripts and types into them the same way the desktop chat view does.
 *
 * - Sessions: GET /api/sessions; live via SSE /api/events (terminal output filtered out).
 * - Conversation: GET /api/sessions/:id/last-response?context=chat-history (chat-preview for
 *   modes that only mirror the pane); a tool call's details with &toolId=.
 * - Send: POST /api/sessions/:id/input { useMux: true, clientId, seq, paneChat? }.
 * - Stop: Esc into the pane. Approvals: GET /api/approvals, POST /api/approvals/:id/answer.
 *
 * Model and user text is rendered through marked + the shared DOMPurify sanitizer
 * (sanitize-html.js); everything else is set with textContent.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const SVG_CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
  const SVG_MORE =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg>';
  const SVG_FOLDER =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

  const state = {
    config: { chatModes: [], previewModes: [], agents: [] },
    sessions: new Map(),
    approvals: [],
    current: null, // session id shown in the chat pane
    chat: null, // { sessionId, messages, tools, keySig }
    pending: [], // { sessionId, text, at, el }
    toolCache: new Map(),
    drafts: new Map(),
    uploading: new Set(),
    dictating: false,
    clientId: `m-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`,
    seq: 0,
    sending: false,
    turnStart: new Map(),
  };

  // ─── API ────────────────────────────────────────────────────

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, init);
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok || (json && json.success === false)) {
      const msg = (json && (json.error || json.message)) || `HTTP ${res.status}`;
      throw new Error(typeof msg === 'string' ? msg : 'Request failed');
    }
    return json && Object.prototype.hasOwnProperty.call(json, 'data') ? json.data : json;
  }

  // ─── Helpers ────────────────────────────────────────────────

  const agentLabel = (mode) => state.config.agents.find((a) => a.id === mode)?.label || mode || 'Agent';
  const isPreview = (s) => state.config.previewModes.includes(s?.mode);
  const hasChat = (s) => !!s && (state.config.chatModes.includes(s.mode) || isPreview(s));
  const baseName = (p) => (p || '').replace(/\/+$/, '').split('/').pop() || p || '';
  const exited = (s) =>
    !s || !!s.paneExit || s.status === 'stopped' || s.status === 'error' || (s.pid == null && s.status !== 'busy');

  function relTime(ms) {
    if (!ms) return '';
    const d = Date.now() - ms;
    if (d < 60e3) return 'now';
    if (d < 3600e3) return `${Math.floor(d / 60e3)}m`;
    if (d < 86400e3) return `${Math.floor(d / 3600e3)}h`;
    const date = new Date(ms);
    if (d < 7 * 86400e3) return date.toLocaleDateString(undefined, { weekday: 'short' });
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function clock(ts) {
    const t = typeof ts === 'number' ? ts : Date.parse(ts || '');
    return Number.isFinite(t) ? new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
  }
  function elapsed(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  }

  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  function renderMarkdown(text) {
    const div = el('div', 'md');
    const src = String(text || '');
    if (window.marked && window.sanitizeMarkdownHtml) {
      try {
        div.innerHTML = window.sanitizeMarkdownHtml(window.marked.parse(src, { breaks: false, gfm: true }));
        for (const a of div.querySelectorAll('a[href]')) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        return div;
      } catch {
        /* fall through to plain text */
      }
    }
    div.style.whiteSpace = 'pre-wrap';
    div.textContent = src;
    return div;
  }

  function approvalFor(sessionId) {
    const items = state.approvals.filter((a) => a.sessionId === sessionId && a.kind !== 'idle');
    return items.reduce((best, a) => (!best || a.createdAt > best.createdAt ? a : best), null);
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  // ─── Session list ───────────────────────────────────────────

  async function loadSessions() {
    const list = await api('/api/sessions');
    const arr = Array.isArray(list) ? list : list?.sessions || [];
    const before = state.current ? state.sessions.get(state.current) : null;
    state.sessions = new Map(arr.map((s) => [s.id, s]));
    if (before && !state.sessions.has(before.id)) state.gone = before;
    renderList();
    if (state.current) {
      renderChatHeader();
      renderApproval();
      syncComposer();
    }
  }

  async function loadApprovals() {
    try {
      const data = await api('/api/approvals');
      state.approvals = Array.isArray(data?.approvals) ? data.approvals : [];
    } catch {
      state.approvals = [];
    }
    renderList();
    if (state.current) renderApproval();
  }

  function sessionRank(s) {
    if (approvalFor(s.id)) return 0;
    if (s.isWorking) return 1;
    return 2;
  }

  function renderList() {
    const ul = $('sessions');
    const arr = [...state.sessions.values()].sort(
      (a, b) => sessionRank(a) - sessionRank(b) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0)
    );
    $('listEmpty').hidden = arr.length > 0;
    ul.replaceChildren(
      ...arr.map((s) => {
        const li = el('li');
        const btn = el('button', 'session');
        btn.type = 'button';
        btn.setAttribute('aria-current', String(s.id === state.current));
        const av = el('span', `avatar ${s.mode || ''}`, (agentLabel(s.mode)[0] || '?').toUpperCase());
        const name = el('span', 's-name', s.name || baseName(s.workingDir) || s.id.slice(0, 8));
        const time = el('span', 's-time', relTime(s.lastActivityAt));
        const sub = el('span', 's-sub');
        if (approvalFor(s.id)) sub.append(el('span', 'pill needs', 'Needs you'));
        else if (s.isWorking) sub.append(el('span', 'pill working dot-anim', 'Working'));
        else if (exited(s)) sub.append(el('span', 'pill exited', 'Exited'));
        sub.append(el('span', '', `${agentLabel(s.mode)} · ${baseName(s.workingDir)}`));
        btn.append(av, name, time, sub);
        btn.addEventListener('click', () => go(`#/s/${s.id}`));
        const more = el('button', 'row-more');
        more.type = 'button';
        more.setAttribute('aria-label', `Actions for ${name.textContent}`);
        more.innerHTML = SVG_MORE;
        more.addEventListener('click', () => openActions(s.id));
        li.append(btn, more);
        return li;
      })
    );
    const dead = arr.filter((s) => exited(s) && !s.isWorking);
    $('cleanup').hidden = dead.length === 0;
    $('cleanupText').textContent = `${dead.length} exited session${dead.length === 1 ? '' : 's'}`;
  }

  // ─── Chat ───────────────────────────────────────────────────

  function openChat(id) {
    const s = state.sessions.get(id);
    // What is on screen stays with the chat it was spoken into.
    if (state.current !== id) endDictation();
    if (state.current && state.current !== id) state.drafts.set(state.current, $('input').value);
    state.current = id;
    state.chat = null;
    state.contextReport = undefined;
    chatRequest = screenRequest = null;
    state.menu = null;
    state.screenText = '';
    state.screenSig = '';
    $('threadInner').replaceChildren();
    $('input').value = state.drafts.get(id) || '';
    autosize();
    $('app').classList.toggle('chatting', true);
    document.querySelector('.chat-pane').classList.toggle('has-chat', !!s);
    renderList();
    renderChatHeader();
    if (!s) return;
    renderApproval();
    loadScreen();
    if (hasChat(s)) loadChat(true);
    else {
      $('threadInner').replaceChildren(
        el('p', 'msg note', `${agentLabel(s.mode)} sessions have no chat view. Use the terminal button above.`)
      );
    }
  }

  function closeChat() {
    if (state.current) state.drafts.set(state.current, $('input').value);
    state.current = null;
    state.chat = null;
    document.querySelector('.chat-pane').classList.remove('has-chat');
    renderList();
  }

  const planSource = (s) => state.config.agents.find((a) => a.id === s?.mode)?.planSource;

  const compact = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`);

  function usageReadings() {
    const s = state.sessions.get(state.current);
    const source = planSource(s);
    let plan = source === 'statusline' ? state.plan : source ? state.plan?.[source] : null;
    // Antigravity meters its Gemini models apart from the Claude and GPT ones.
    if (source === 'antigravity') {
      const model = typeof s.displayModel === 'string' ? s.displayModel : s.displayModel?.model || '';
      plan = /^(claude|gpt)/i.test(model) ? plan?.thirdParty : plan?.gemini;
    }
    const { tokens, windowSize } = (s && state.contextReport) || {};
    const readings = [
      { label: '5h plan', ...plan?.fiveHour },
      { label: '7d plan', ...plan?.sevenDay },
    ]
      .filter(({ usedPercentage, resetAt }) => Number.isFinite(usedPercentage) && (!resetAt || resetAt > Date.now()))
      // The header says "5h 7%"; the sheet keeps the full wording.
      .map((r) => ({ ...r, tag: r.label.split(' ')[0], short: Math.round(r.usedPercentage) + '%' }));
    if (Number.isSafeInteger(tokens) && tokens >= 0) {
      const known = Number.isSafeInteger(windowSize) && windowSize > 0;
      const used = tokens.toLocaleString();
      readings.unshift({
        label: 'Context',
        short: compact(tokens) + (known ? '/' + compact(windowSize) : ' tokens'),
        value: known ? used + ' / ' + windowSize.toLocaleString() + ' tokens' : used + ' tokens',
        usedPercentage: known ? (100 * tokens) / windowSize : null,
      });
    }
    return readings;
  }

  function renderUsage() {
    const bar = $('usage');
    const readings = usageReadings();
    const sig = JSON.stringify(readings);
    if (bar.dataset.readings === sig) return;
    bar.dataset.readings = sig;
    bar.hidden = !readings.length;
    bar.replaceChildren(
      ...readings.map(({ tag, short, usedPercentage }) => {
        const pct = Math.round(Math.max(0, Math.min(100, usedPercentage)));
        const level = pct >= 85 ? 'high' : pct >= 60 ? 'warn' : 'ok';
        const item = el('span', `usage-item ${level}`);
        if (tag) item.append(el('span', '', `${tag} `));
        item.append(el('strong', '', short));
        // The context is also a line along the bottom of the header.
        if (tag || usedPercentage === null) return item;
        const track = el('span', 'usage-track');
        const fill = el('i');
        fill.style.width = pct + '%';
        track.append(fill);
        item.append(track);
        return item;
      })
    );
  }

  function showUsage() {
    const rows = usageReadings().map(({ label, value, usedPercentage, resetAt }) => {
      const row = el('p', '', label + ' · ' + (value ?? Math.round(usedPercentage) + '% used'));
      if (resetAt) row.append(el('span', 'usage-reset', 'Resets ' + new Date(resetAt).toLocaleString()));
      return row;
    });
    showSheet(
      ...sheetHead('Usage', 'Context is per conversation. Plan limits are shared across the account.'),
      ...rows,
      sheetButton('Done', 'cancel', closeSheet)
    );
  }

  function renderChatHeader() {
    renderUsage();
    const s = state.sessions.get(state.current);
    if (!s) {
      $('statusLine').hidden = true;
      $('stopBtn').hidden = true;
      return;
    }
    $('chatName').textContent = s.name || baseName(s.workingDir);
    const model = typeof s.displayModel === 'string' ? s.displayModel : s.displayModel?.model;
    // The model says enough about the agent; the message box names it too.
    const bits = [model || agentLabel(s.mode), baseName(s.workingDir)];
    $('chatSub').textContent = bits.join(' · ');
    $('termLink').href = `/session/${encodeURIComponent(s.id)}`;
    renderStatus();
    syncComposer();
  }

  function renderStatus() {
    const s = state.sessions.get(state.current);
    const line = $('statusLine');
    const working = !!s?.isWorking;
    $('stopBtn').hidden = !working || isPreview(s);
    const warning = !working && s && !exited(s) && state.notice?.sessionId === s.id ? state.notice.text : '';
    if (warning) {
      line.hidden = false;
      line.replaceChildren(el('span', '', warning));
      return;
    }
    if (!s || (!working && !exited(s))) {
      line.hidden = true;
      return;
    }
    line.hidden = false;
    line.replaceChildren();
    if (working) {
      const start = state.turnStart.get(s.id) || s.lastSubmitAt || s.lastPromptTime;
      line.append(
        el('span', 'spinner'),
        el('span', '', start ? `Working · ${elapsed(Date.now() - start)}` : 'Working')
      );
    } else {
      line.hidden = true;
    }
  }
  setInterval(() => state.current && renderStatus(), 1000);

  let chatRequest = null;
  async function loadChat(first) {
    const id = state.current;
    const s = state.sessions.get(id);
    if (!s || !hasChat(s)) return;
    if (chatRequest) {
      chatRequest.again = true;
      return;
    }
    const request = (chatRequest = {});
    try {
      const ctx = isPreview(s) ? 'chat-preview' : 'chat-history';
      const data = await api(`/api/sessions/${encodeURIComponent(id)}/last-response?context=${ctx}`);
      if (state.current !== id || request !== chatRequest) return;
      // Read from the transcript (Codex, Antigravity); Claude's comes off the statusline.
      if (planSource(s) !== 'statusline' && data?.contextReport !== undefined) {
        state.contextReport = data.contextReport;
        renderUsage();
      }
      const messages = Array.isArray(data?.messages) ? data.messages : [];
      const tools = Array.isArray(data?.tools) ? data.tools : [];
      const sig = `${messages.length}|${tools.length}|${messages.at(-1)?.text?.length || 0}|${tools.map((t) => t.status).join('')}`;
      if (!first && state.chat?.sig === sig) return;
      state.chat = { sessionId: id, messages, tools, sig };
      renderThread(first);
    } catch (e) {
      if (first && state.current === id && request === chatRequest)
        $('threadInner').replaceChildren(el('p', 'msg note', `Could not read the conversation: ${e.message}`));
    } finally {
      if (request === chatRequest) {
        chatRequest = null;
        if (request.again) loadChat(false);
      }
    }
  }
  const reloadChat = debounce(() => loadChat(false), 250);

  function nearBottom() {
    const t = $('thread');
    return t.scrollHeight - t.scrollTop - t.clientHeight < 80;
  }
  function scrollToBottom() {
    const t = $('thread');
    t.scrollTop = t.scrollHeight;
  }

  function renderThread(forceBottom) {
    const { messages, tools, sessionId } = state.chat;
    const stick = forceBottom || nearBottom();
    const inner = $('threadInner');
    const openTools = new Set([...inner.querySelectorAll('details[open][data-tool]')].map((d) => d.dataset.tool));
    const openGroups = new Set([...inner.querySelectorAll('details.tools[open]')].map((d) => d.dataset.at));
    const frag = document.createDocumentFragment();
    const toolsAt = new Map();
    for (const t of tools) {
      const at = Math.min(Math.max(0, t.at | 0), messages.length);
      if (!toolsAt.has(at)) toolsAt.set(at, []);
      toolsAt.get(at).push(t);
    }
    for (let i = 0; i <= messages.length; i++) {
      if (toolsAt.has(i)) frag.append(renderToolGroup(sessionId, i, toolsAt.get(i), openTools, openGroups));
      if (i === messages.length) break;
      frag.append(renderMessage(messages[i]));
    }
    // Messages sent from here that the transcript does not show yet.
    const now = Date.now();
    state.pending = state.pending.filter((p) => {
      if (p.sessionId !== sessionId) return true;
      const seen =
        untimedCopies(messages, p.text) > p.before ||
        messages.some(
          (m) =>
            m.role === 'user' && Date.parse(m.timestamp || '') >= p.at - 5000 && normalize(m.text) === normalize(p.text)
        );
      return !seen && now - p.at < 120e3;
    });
    for (const p of state.pending)
      if (p.sessionId === sessionId) frag.append(renderMessage({ role: 'user', text: p.text }, true));
    if (!messages.length && !state.pending.some((p) => p.sessionId === sessionId)) {
      frag.append(el('p', 'msg note', 'No messages yet.'));
    }
    inner.replaceChildren(frag);
    if (stick) scrollToBottom();
  }
  const normalize = (t) =>
    String(t || '')
      .replace(/\s+/g, ' ')
      .trim();
  // OpenCode's history has no timestamps: there a sent message is one more copy than before.
  const untimedCopies = (messages, text) =>
    messages.filter((m) => m.role === 'user' && !m.timestamp && normalize(m.text) === normalize(text)).length;

  function renderMessage(m, pending) {
    const role = m.role === 'user' || m.role === 'assistant' ? m.role : 'note';
    const wrap = el('div', `msg ${role}${pending ? ' pending' : ''}`);
    if (role === 'user') {
      const b = el('div', 'bubble', m.text || '');
      wrap.append(linkifyPaths(b));
    } else if (role === 'assistant') {
      wrap.append(linkifyPaths(renderMarkdown(m.text)));
    } else {
      wrap.textContent = m.text || '';
    }
    return wrap;
  }

  function renderToolGroup(sessionId, at, list, openTools, openGroups) {
    const group = el('details', 'tools');
    group.dataset.at = String(at);
    if (openGroups.has(String(at))) group.open = true;
    const sum = el('summary');
    const running = list.some((t) => t.status === 'pending');
    const failed = list.filter((t) => t.status === 'error').length;
    const names = [...new Set(list.map((t) => t.name))].slice(0, 3).join(', ');
    sum.innerHTML = SVG_CHEVRON;
    sum.append(
      document.createTextNode(
        `${list.length === 1 ? list[0].name : `${list.length} tool calls`}${list.length > 1 && names ? ` · ${names}` : ''}${failed ? ` · ${failed} failed` : ''}${running ? ' · running' : ''}`
      )
    );
    group.append(sum);
    for (const t of list) {
      const d = el('details', 'tool');
      d.dataset.tool = t.id;
      const s = el('summary');
      s.append(
        el('span', '', t.name),
        el('span', `st ${t.status}`, t.status === 'pending' ? 'running' : t.status === 'error' ? 'failed' : '')
      );
      const body = el('div', 'tool-body');
      d.append(s, body);
      d.addEventListener('toggle', () => d.open && loadTool(sessionId, t.id, body));
      if (openTools.has(t.id)) {
        d.open = true;
        loadTool(sessionId, t.id, body);
      }
      group.append(d);
    }
    return group;
  }

  async function loadTool(sessionId, toolId, body) {
    const key = `${sessionId}:${toolId}`;
    let tool = state.toolCache.get(key);
    if (!tool) {
      body.replaceChildren(el('div', 'lbl', 'Loading…'));
      try {
        const data = await api(
          `/api/sessions/${encodeURIComponent(sessionId)}/last-response?context=chat-history&toolId=${encodeURIComponent(toolId)}`
        );
        tool = data?.tool;
        if (tool && tool.status !== 'pending') state.toolCache.set(key, tool);
      } catch (e) {
        body.replaceChildren(el('div', 'lbl', `Could not load: ${e.message}`));
        return;
      }
    }
    if (!tool) {
      body.replaceChildren(el('div', 'lbl', 'No details.'));
      return;
    }
    const parts = [];
    if (tool.input) parts.push(el('div', 'lbl', 'Input'), el('pre', '', tool.input));
    if (tool.output) parts.push(el('div', 'lbl', 'Output'), el('pre', '', tool.output));
    body.replaceChildren(...(parts.length ? parts.map(linkifyPaths) : [el('div', 'lbl', 'No details.')]));
  }

  // ─── Approvals ──────────────────────────────────────────────

  function renderApproval() {
    const box = $('approval');
    const s = state.sessions.get(state.current);
    const item = s ? approvalFor(s.id) : null;
    if (!s && state.gone?.id === state.current) {
      renderGone(box, state.gone);
      return;
    }
    if (s && exited(s)) {
      renderExited(box, s);
      return;
    }
    if (s && state.menu?.sessionId === s.id && (!item || item.answerInTerminal)) {
      renderMenu(box, s, state.menu);
      return;
    }
    if (!item) {
      box.hidden = true;
      box.replaceChildren();
      syncComposer();
      return;
    }
    box.hidden = false;
    const title =
      item.kind === 'question' ? `${agentLabel(s.mode)} has a question` : `${agentLabel(s.mode)} wants permission`;
    const parts = [el('h3', '', title)];
    const detail = [item.toolName, item.toolSummary || item.message].filter(Boolean).join(': ');
    if (detail) parts.push(el('p', 'ap-detail', detail));
    const actions = el('div', 'ap-actions');
    if (item.answerInTerminal) {
      if (item.context) parts.push(el('pre', '', item.context.split('\n').slice(-14).join('\n')));
      const a = el('a', 'btn primary', 'Answer in terminal');
      a.href = `/session/${encodeURIComponent(s.id)}`;
      a.target = '_blank';
      a.rel = 'noopener';
      actions.append(a);
    } else if (Array.isArray(item.options) && item.options.length) {
      for (const o of item.options) {
        const b = el('button', `btn opt${o.n === 1 ? ' primary' : ''}`, `${o.n}. ${o.label}`);
        b.type = 'button';
        b.addEventListener('click', () => answer(item, { action: 'option', option: o.n }, actions));
        actions.append(b);
      }
      const esc = el('button', 'btn ghost', 'Dismiss (Esc)');
      esc.type = 'button';
      esc.addEventListener('click', () => answer(item, { action: 'deny' }, actions));
      actions.append(esc);
    } else {
      const yes = el('button', 'btn primary', 'Allow');
      const no = el('button', 'btn', 'Deny');
      yes.type = no.type = 'button';
      yes.addEventListener('click', () => answer(item, { action: 'approve' }, actions));
      no.addEventListener('click', () => answer(item, { action: 'deny' }, actions));
      actions.append(yes, no);
    }
    parts.push(actions);
    box.replaceChildren(...parts);
    syncComposer();
    if (nearBottom()) requestAnimationFrame(scrollToBottom);
  }

  async function answer(item, body, actions) {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    try {
      await api(`/api/approvals/${encodeURIComponent(item.id)}/answer`, { method: 'POST', body });
      state.approvals = state.approvals.filter((a) => a.id !== item.id);
      renderApproval();
      renderList();
    } catch (e) {
      toast(`Not sent: ${e.message}`);
      for (const b of actions.querySelectorAll('button')) b.disabled = false;
      loadApprovals();
    }
  }

  // ─── The agent's screen: menus it draws, and exits ──────────

  // A menu the agent drew in its pane (folder trust, login, a Codex approval, a picker).
  // Found only with a key hint on screen, so Claude's own `❯` prompt is never taken for one.
  // Claude writes "Enter to confirm · Esc to cancel", Codex "enter select · esc back".
  const MENU_HINT =
    /enter (to )?(confirm|select|continue)|esc (to )?(cancel|go back|back|exit|close)|↑\/?↓ to (navigate|select)|press enter/i;
  const SCROLL_MARK = /^\s*[↑↓]\s*$/; // a long menu's "more above/below" line
  const MARK = /^\s*[❯›▶>]\s+/;
  const RULE = /^\s*[─━═]{8,}\s*$/; // a horizontal rule, never an option

  // agy's footer under its input box reads "esc to cancel" while it works:
  // rule, `>` prompt (maybe wrapped), rule, then the hint. That is no menu.
  function underComposer(tail, hintAt) {
    if (!RULE.test(tail[hintAt - 1] || '')) return false;
    for (let i = hintAt - 2; i >= Math.max(0, hintAt - 12); i--) {
      if (RULE.test(tail[i])) return /^\s*>/.test(tail[i + 1] || '');
    }
    return false;
  }

  function parseMenu(text, dimLines) {
    const dim = new Set(dimLines || []);
    const lines = String(text || '')
      .split('\n')
      .map((l) => l.replace(/\s+$/, ''));
    while (lines.length && !lines.at(-1)) lines.pop();
    const tail = lines.slice(-40);
    const hintAt = tail.findLastIndex((l) => MENU_HINT.test(l));
    if (hintAt < 0 || underComposer(tail, hintAt)) return null;
    // The selected option: the last marked line above the hint.
    let sel = -1;
    for (let i = hintAt; i >= Math.max(0, hintAt - 25); i--) {
      if (MARK.test(tail[i])) {
        sel = i;
        break;
      }
    }
    // The option block: the run of non-blank lines around the selection.
    const options = [];
    let selected = -1;
    if (sel >= 0) {
      let a = sel;
      let b = sel;
      const edge = (l) => !l.trim() || MENU_HINT.test(l) || SCROLL_MARK.test(l) || RULE.test(l);
      while (a > 0 && !edge(tail[a - 1])) a--;
      while (b < hintAt - 1 && !edge(tail[b + 1])) b++;
      // A numbered menu: only numbered lines are options, the rest continue the one above.
      // Unnumbered (the trust dialog): every line is an option.
      const NUM = /^\d+[.)]\s/;
      const text = (i) => tail[i].replace(MARK, '').trim();
      const numbered = NUM.test(text(sel));
      for (let i = a; i <= b; i++) {
        // Not a choice: a wrapped line of a numbered menu, or a dimmed description.
        if (numbered ? !NUM.test(text(i)) : i !== sel && dim.has(text(i))) {
          if (options.length) options.at(-1).more = `${options.at(-1).more || ''} ${text(i)}`.trim();
          continue;
        }
        if (i === sel) selected = options.length;
        options.push({ label: text(i) });
      }
      // A first line that is a heading rather than an option (no number, before the selection).
      if (options.length > 2 && selected > 0 && !/^\d+[.)]/.test(options[0].label) && /[:?]$/.test(options[0].label)) {
        options.shift();
        selected--;
      }
    }
    for (const o of options) {
      const m = /^(\d)[.)]\s+(.*)$/.exec(o.label);
      if (m) {
        o.digit = m[1];
        o.label = m[2];
      }
      // Columns padded with spaces (a description beside the name): keep them apart.
      o.label = o.label.replace(/\s{2,}/g, ' · ');
    }
    const top = Math.max(0, (sel >= 0 ? sel : hintAt) - 14);
    const snapshot = tail
      .slice(top, hintAt + 1)
      .join('\n')
      .replace(/^\n+/, '');
    return { snapshot, options, selected, sig: tail.slice(top, hintAt + 1).join('\n') };
  }

  async function keys(id, input) {
    await api(`/api/sessions/${encodeURIComponent(id)}/input`, { method: 'POST', body: { input } });
  }

  async function pickOption(menu, index, actions) {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    const o = menu.options[index];
    try {
      if (o.digit) await keys(menu.sessionId, o.digit);
      else {
        const delta = index - menu.selected;
        const step = delta > 0 ? '\x1b[B' : '\x1b[A';
        for (let i = 0; i < Math.abs(delta); i++) {
          await keys(menu.sessionId, step);
          await new Promise((r) => setTimeout(r, 120));
        }
        await keys(menu.sessionId, '\r');
      }
    } catch (e) {
      toast(`Not sent: ${e.message}`);
    }
    state.menu = null;
    setTimeout(() => loadScreen(), 600);
  }

  function renderMenu(box, s, menu) {
    box.hidden = false;
    const readable = menu.options.length >= 2 && menu.selected >= 0;
    // The screen itself only when the choices could not be read off it.
    const parts = [el('h3', '', `${agentLabel(s.mode)} is waiting for a choice`)];
    if (!readable) parts.push(el('pre', '', menu.snapshot));
    const actions = el('div', 'ap-actions');
    if (readable) {
      menu.options.forEach((o, i) => {
        const b = el(
          'button',
          `btn opt${i === menu.selected ? ' current' : ''}`,
          o.digit ? `${o.digit}. ${o.label}` : o.label
        );
        b.type = 'button';
        b.addEventListener('click', () => pickOption(menu, i, actions));
        actions.append(b);
      });
    }
    for (const [label, input] of [
      ['↑', '\x1b[A'],
      ['↓', '\x1b[B'],
      ['Enter', '\r'],
      ['Esc', '\x1b'],
    ]) {
      const b = el('button', 'btn key', label);
      b.type = 'button';
      b.addEventListener('click', async () => {
        try {
          await keys(s.id, input);
        } catch (e) {
          toast(`Not sent: ${e.message}`);
        }
        setTimeout(() => loadScreen(), 400);
      });
      actions.append(b);
    }
    parts.push(actions);
    box.replaceChildren(...parts);
    syncComposer();
  }

  function renderExited(box, s) {
    box.hidden = false;
    const parts = [el('h3', '', `${agentLabel(s.mode)} has exited`)];
    if (state.screenText) {
      const last = state.screenText
        .split('\n')
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .slice(-8)
        .join('\n');
      if (last) parts.push(el('pre', '', last));
    }
    const actions = el('div', 'ap-actions');
    const b = el('button', 'btn primary', `Restart ${agentLabel(s.mode)}`);
    b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await api(`/api/mobile/sessions/${encodeURIComponent(s.id)}/restart`, { method: 'POST', body: {} });
        s.paneExit = null;
        state.screenSig = '';
        renderApproval();
        setTimeout(() => {
          refreshSessions();
          loadScreen();
        }, 1200);
      } catch (e) {
        toast(`Restart failed: ${e.message}`);
        b.disabled = false;
      }
    });
    actions.append(b);
    parts.push(actions);
    box.replaceChildren(...parts);
    syncComposer();
  }

  function renderGone(box, g) {
    box.hidden = false;
    const actions = el('div', 'ap-actions');
    const b = el('button', 'btn primary', `New ${agentLabel(g.mode)} chat in ${baseName(g.workingDir)}`);
    b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const created = await api('/api/sessions', {
          method: 'POST',
          body: { workingDir: g.workingDir, mode: g.mode },
        });
        const id = created?.session?.id || created?.id;
        await api(`/api/sessions/${encodeURIComponent(id)}/interactive`, { method: 'POST', body: {} });
        await loadSessions();
        go(`#/s/${id}`);
      } catch (e) {
        toast(`Could not start: ${e.message}`);
        b.disabled = false;
      }
    });
    actions.append(b);
    box.replaceChildren(
      el('h3', '', 'This session has ended'),
      el('p', 'ap-detail', 'Codeman closed it when the agent quit.'),
      actions
    );
    syncComposer();
  }

  let screenRequest = null;
  async function loadScreen() {
    const id = state.current;
    if (!id || screenRequest) return;
    const request = (screenRequest = {});
    try {
      const data = await api(`/api/mobile/sessions/${encodeURIComponent(id)}/screen`);
      if (state.current !== id || request !== screenRequest) return;
      state.screenText = data?.text || '';
      const s = state.sessions.get(id);
      if (planSource(s) === 'statusline') {
        state.contextReport = data?.contextReport;
      }
      renderUsage();
      if (s && data?.exited && !s.paneExit) s.paneExit = { status: 0, at: Date.now() };
      if (s && !data?.exited && s.paneExit) s.paneExit = null;
      state.notice = { sessionId: id, text: data?.notice || '' };
      const menu = data?.exited ? null : parseMenu(state.screenText, data?.dimLines);
      state.menu = menu ? { ...menu, sessionId: id } : null;
      const sig = `${!!data?.exited}|${menu?.sig || ''}`;
      if (sig !== state.screenSig) {
        state.screenSig = sig;
        renderApproval();
        renderList();
      }
      renderStatus();
      syncComposer();
    } catch {
      /* keep the last reading */
    } finally {
      if (request === screenRequest) screenRequest = null;
    }
  }

  // ─── Composer ───────────────────────────────────────────────

  function autosize() {
    const ta = $('input');
    ta.style.height = 'auto';
    // Hidden (the chat pane off screen) it measures 0: leave the CSS height until it shows.
    if (ta.scrollHeight > 0) ta.style.height = `${Math.min(ta.scrollHeight, window.innerHeight * 0.4)}px`;
  }

  function composeBlock(s) {
    if (!s) return 'This session has ended';
    if (!hasChat(s)) return 'No chat for this agent';
    if (exited(s)) return 'The agent has exited';
    if (state.menu?.sessionId === s.id) return 'Answer the menu above first';
    if (approvalFor(s.id)) return 'Answer the request above first';
    return '';
  }

  function syncComposer() {
    const s = state.sessions.get(state.current);
    const block = composeBlock(s);
    const ta = $('input');
    ta.disabled = !!block && !block.startsWith('Answer');
    ta.placeholder = block || `Message ${agentLabel(s?.mode)}`;
    $('composer').classList.toggle('disabled', !!block);
    $('micBtn').disabled = ta.disabled;
    $('cmdBtn').hidden = !commandSet(s);
    $('cmdBtn').disabled = !!block;
    ta.readOnly = state.dictating;
    $('sendBtn').disabled =
      !!block || state.sending || state.dictating || state.uploading.has(state.current) || !ta.value.trim();
  }

  // Dictation through the server's Claude login (voice-input.js): the words appear in the
  // message box at the cursor, to be checked before sending.
  function endDictation() {
    if (!state.dictating) return;
    state.dictating = false;
    ClaudeVoiceProvider._cleanup();
    $('micBtn').classList.remove('recording');
    $('micBtn').setAttribute('aria-pressed', 'false');
    syncComposer();
  }

  function toggleDictation() {
    // The last words arrive after the stop, so the recording ends in onEnd.
    if (state.dictating) return ClaudeVoiceProvider.stop();
    const ta = $('input');
    if (ta.disabled || state.uploading.has(state.current)) return;
    const before = ta.value.slice(0, ta.selectionStart);
    const after = ta.value.slice(ta.selectionEnd);
    let spoken = '';
    const show = (interim) => {
      const words = [spoken, interim].filter(Boolean).join(' ');
      const head = before + (words && /\S$/.test(before) ? ' ' : '') + words;
      ta.value = head + (words && /^\S/.test(after) ? ' ' : '') + after;
      ta.setSelectionRange(head.length, head.length);
      autosize();
      ta.scrollTop = ta.scrollHeight;
    };
    state.dictating = true;
    $('micBtn').classList.add('recording');
    $('micBtn').setAttribute('aria-pressed', 'true');
    ta.blur();
    syncComposer();
    const config = VoiceInput._getDeepgramConfig();
    ClaudeVoiceProvider.start({
      language: config.language || 'en-US',
      keyterms: (config.keyterms || DEFAULT_VOICE_KEYTERMS)
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      onResult: (text, isFinal) => {
        if (!isFinal) return show(text);
        spoken = [spoken, text].filter(Boolean).join(' ');
        show('');
      },
      onError: (message) => {
        toast(message);
        endDictation();
      },
      onEnd: endDictation,
    });
  }

  async function initDictation() {
    // Stopping to think must not end a recording; the desktop's 6 s is too eager here.
    // A silence limit chosen in the desktop's voice settings still wins.
    ClaudeVoiceProvider.SILENCE_MS = 60_000;
    try {
      const status = await api('/api/voice/status');
      $('micBtn').hidden = !status?.available;
    } catch {
      /* no dictation on this server */
    }
  }

  async function pasteImages(ev) {
    const id = state.current;
    const ta = ev.currentTarget;
    const data = ev.clipboardData;
    if (!id || ta.disabled || !data) return;
    const files = Array.from(data.files);
    if (!files.length) {
      for (const item of data.items || []) {
        const file = item.kind === 'file' && item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    const uploader = { ...window.promptUploads, showToast: toast };
    const images = uploader._admitPromptAttachments(files, {
      imagesOnly: true,
      textPasted: data.types.includes('text/plain'),
    });
    if (!images.length) return;
    ev.preventDefault();
    if (state.uploading.has(id)) {
      toast('Wait for the current upload to finish, then paste again.');
      return;
    }

    const { value, selectionStart, selectionEnd } = ta;
    state.uploading.add(id);
    syncComposer();
    try {
      const paths = await uploader._uploadAndInsertImages(images, { sessionId: id, insert: false });
      if (!paths.length) return;
      // Preserve edits made during the upload and never paste into a different chat.
      const active = state.current === id;
      const draft = active ? ta.value : state.drafts.get(id) || '';
      const before = draft === value ? draft.slice(0, selectionStart) : draft;
      const after = draft === value ? draft.slice(selectionEnd) : '';
      const insert = (/\S$/.test(before) ? ' ' : '') + paths.join(' ') + (/^\s/.test(after) ? '' : ' ');
      if (active) {
        ta.setRangeText(insert, before.length, draft.length - after.length, 'end');
        autosize();
      } else {
        state.drafts.set(id, before + insert + after);
      }
    } finally {
      state.uploading.delete(id);
      syncComposer();
    }
  }

  async function send() {
    const id = state.current;
    const s = state.sessions.get(id);
    const ta = $('input');
    const draft = ta.value;
    const text = draft.replace(/\r\n?/g, '\n').trimEnd();
    if (!text.trim() || state.sending || state.dictating || state.uploading.has(id)) return;
    const block = composeBlock(s);
    if (block) {
      toast(block);
      return;
    }
    await loadScreen();
    const late = composeBlock(state.sessions.get(id));
    if (late || state.current !== id || state.uploading.has(id) || ta.value !== draft || state.sending) {
      if (late) toast(late);
      return;
    }
    const paneChat = isPreview(s) ? s.mode : null;
    if (paneChat && text.includes('\n')) {
      toast('This agent takes one line at a time here. Use the terminal for multiline messages.');
      return;
    }
    if (text.length > 64 * 1024) {
      toast('Message too long');
      return;
    }
    state.sending = true;
    const before = state.chat?.sessionId === id ? untimedCopies(state.chat.messages, text) : 0;
    const pending = { sessionId: id, text, at: Date.now(), before };
    state.pending.push(pending);
    ta.value = '';
    state.drafts.delete(id);
    autosize();
    syncComposer();
    if (state.chat?.sessionId === id) renderThread(true);
    const seq = ++state.seq;
    let ok = false;
    let err = '';
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 600 * attempt));
      try {
        await api(`/api/sessions/${encodeURIComponent(id)}/input`, {
          method: 'POST',
          body: { input: `${text}\r`, useMux: true, clientId: state.clientId, seq, ...(paneChat ? { paneChat } : {}) },
        });
        ok = true;
      } catch (e) {
        err = e.message;
        if (/^HTTP 4|refus|not|invalid|busy|dialog/i.test(err)) break;
      }
    }
    state.sending = false;
    if (ok) {
      state.turnStart.set(id, Date.now());
      reloadChat();
      setTimeout(reloadChat, 1500);
    } else {
      state.pending = state.pending.filter((p) => p !== pending);
      if (state.current === id) {
        ta.value = ta.value ? `${text}\n\n${ta.value}` : text;
        autosize();
        if (state.chat?.sessionId === id) renderThread(false);
      } else state.drafts.set(id, text);
      toast(`Not sent: ${err}`);
    }
    syncComposer();
  }

  async function stop() {
    const id = state.current;
    if (!id) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}/input`, { method: 'POST', body: { input: '\x1b' } });
    } catch (e) {
      toast(`Stop failed: ${e.message}`);
    }
  }

  // ─── New chat ───────────────────────────────────────────────

  const agentInfo = (mode) => state.config.agents.find((a) => a.id === mode) || null;
  const tildify = (p) => (state.home && p.startsWith(state.home) ? `~${p.slice(state.home.length)}` : p);

  let newAgent = null;
  async function openNew() {
    const sheet = $('newSheet');
    $('newError').hidden = true;
    $('nameInput').value = '';
    const agents = state.config.agents.filter(
      (a) => state.config.chatModes.includes(a.id) || state.config.previewModes.includes(a.id)
    );
    newAgent = newAgent && agents.some((a) => a.id === newAgent) ? newAgent : agents[0]?.id;
    const chips = $('agentChips');
    chips.replaceChildren(
      ...agents.map((a) => {
        const c = el('button', 'chip', a.label);
        c.type = 'button';
        c.setAttribute('role', 'radio');
        c.setAttribute('aria-checked', String(a.id === newAgent));
        c.addEventListener('click', () => {
          newAgent = a.id;
          for (const x of chips.children) x.setAttribute('aria-checked', String(x === c));
          fillModels();
        });
        return c;
      })
    );
    fillModels();
    // Folder shortcuts: recent session folders first, then Codeman cases.
    const dirs = [];
    const add = (d) => d && !dirs.includes(d) && dirs.push(d);
    for (const s of [...state.sessions.values()].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0)))
      add(s.workingDir);
    try {
      const cases = await api('/api/cases');
      for (const c of Array.isArray(cases) ? cases : []) if (c.location === 'local') add(c.path);
    } catch {
      /* shortcuts only */
    }
    $('dirChips').replaceChildren(
      ...dirs.slice(0, 6).map((d) => {
        const c = el('button', 'chip', baseName(d));
        c.type = 'button';
        c.title = d;
        c.addEventListener('click', () => browse(d));
        return c;
      })
    );
    $('dirInput').value = '';
    sheet.showModal();
    $('nameInput').blur();
    if (!state.browsePath) await browse(null);
    else await browse(state.browsePath);
  }

  /** The model menu for the agent picked in the sheet: "Default" (the agent's own) plus its list. */
  function fillModels() {
    const info = agentInfo(newAgent);
    const sel = $('modelSelect');
    const models = info?.createVia ? info.models || [] : [];
    $('modelField').hidden = models.length === 0;
    const def = el('option', '', info?.defaultLabel ? `Default (${info.defaultLabel})` : 'Default');
    def.value = '';
    const last = localStorage.getItem(`m:model:${newAgent}`) || '';
    sel.replaceChildren(
      def,
      ...models.map((m) => {
        const o = el('option', '', m.label === m.id ? m.id : `${m.label}`);
        o.value = m.id;
        return o;
      })
    );
    sel.value = models.some((m) => m.id === last) ? last : '';
  }

  /** Shows a folder's subfolders in the sheet and makes it the chosen folder. null: ~/Projects. */
  let browseSeq = 0;
  async function browse(path) {
    const seq = ++browseSeq;
    const list = $('brList');
    let data;
    try {
      if (path === null) {
        const root = await api('/api/filesystem/browse');
        // Without a path Codeman opens its cases folder; the home root is listed among the roots.
        const roots = Array.isArray(root?.roots) ? root.roots : [];
        state.home =
          (roots.find((r) => r.label === 'Home') || roots.slice().sort((a, b) => a.path.length - b.path.length)[0])
            ?.path || '';
        try {
          data = await api(`/api/filesystem/browse?path=${encodeURIComponent(`${state.home}/Projects`)}`);
        } catch {
          data = root;
        }
      } else {
        data = await api(`/api/filesystem/browse?path=${encodeURIComponent(path)}`);
      }
    } catch (e) {
      if (seq !== browseSeq) return;
      list.replaceChildren(el('li', 'br-empty', e.message));
      return;
    }
    if (seq !== browseSeq) return;
    if (!state.home) state.home = (data.roots || []).find((r) => r.label === 'Home')?.path || '';
    state.browsePath = data.path;
    $('dirInput').value = data.path;
    // Long paths keep their end, the part that tells folders apart.
    const shown = tildify(data.path);
    const parts = shown.split('/');
    $('brPath').textContent = shown.length > 34 && parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : shown;
    $('brPath').title = data.path;
    $('brUp').disabled = !data.parent;
    $('brUp').onclick = () => data.parent && browse(data.parent);
    const dirs = (data.entries || []).filter((e) => e.type === 'directory');
    list.replaceChildren(
      ...(dirs.length
        ? dirs.map((d) => {
            const li = el('li');
            const b = el('button', 'br-item');
            b.type = 'button';
            b.innerHTML = SVG_FOLDER;
            b.append(el('span', '', d.name));
            b.insertAdjacentHTML('beforeend', SVG_CHEVRON);
            b.addEventListener('click', () => browse(d.path));
            li.append(b);
            return li;
          })
        : [el('li', 'br-empty', 'No subfolders')])
    );
    list.scrollTop = 0;
  }

  async function startNew(ev) {
    ev.preventDefault();
    const err = $('newError');
    const dir = $('dirInput').value.trim();
    if (!newAgent || !dir.startsWith('/')) {
      err.textContent = 'Pick an agent and a folder.';
      err.hidden = false;
      return;
    }
    const btn = $('startBtn');
    btn.disabled = true;
    try {
      const body = { workingDir: dir, mode: newAgent };
      const name = $('nameInput').value.trim();
      if (name) body.name = name;
      const info = agentInfo(newAgent);
      const model = $('modelField').hidden ? '' : $('modelSelect').value;
      if (model && info?.createVia) {
        const via = info.createVia;
        if (via.field) body[via.field] = { [via.param]: model };
        else body[via.param] = model;
      }
      localStorage.setItem(`m:model:${newAgent}`, model);
      const created = await api('/api/sessions', { method: 'POST', body });
      const id = created?.session?.id || created?.id;
      if (!id) throw new Error('No session id returned');
      await api(`/api/sessions/${encodeURIComponent(id)}/interactive`, { method: 'POST', body: {} });
      $('newSheet').close();
      await loadSessions();
      go(`#/s/${id}`);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  // ─── Session actions: rename, model, restart, close ─────────

  function sheetHead(title, sub) {
    const head = [el('h2', '', title)];
    head[0].id = 'actTitle';
    if (sub) head.push(el('p', 'sheet-sub', sub));
    return head;
  }
  function sheetButton(label, cls, onClick) {
    const b = el('button', `act ${cls || ''}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }
  function showSheet(...children) {
    $('actBody').replaceChildren(...children);
    const d = $('actSheet');
    if (!d.open) d.showModal();
  }
  const closeSheet = () => $('actSheet').open && $('actSheet').close();
  const cancelButton = (label = 'Cancel') => sheetButton(label, 'cancel', closeSheet);

  function openActions(id) {
    const s = state.sessions.get(id);
    if (!s) return;
    const title = s.name || baseName(s.workingDir);
    const model = typeof s.displayModel === 'string' ? s.displayModel : s.displayModel?.model;
    const sub = [agentLabel(s.mode), model, tildify(s.workingDir || '')].filter(Boolean).join(' · ');
    const items = [];
    if (id !== state.current) items.push(sheetButton('Open', '', () => (closeSheet(), go(`#/s/${id}`))));
    items.push(sheetButton('Rename', '', () => openRename(s)));
    const info = agentInfo(s.mode);
    if (info?.switchVia && !exited(s)) items.push(sheetButton('Change model', '', () => openModel(s)));
    if (exited(s) && s.paneExit) items.push(sheetButton('Restart agent', '', () => restartSession(s)));
    items.push(
      sheetButton('Open terminal', '', () => {
        closeSheet();
        window.open(`/session/${encodeURIComponent(id)}`, '_blank', 'noopener');
      })
    );
    items.push(sheetButton('Close session', 'danger', () => confirmClose([s])));
    showSheet(...sheetHead(title, sub), el('div', 'act-list'), cancelButton());
    $('actBody')
      .querySelector('.act-list')
      .append(...items);
  }

  function openRename(s) {
    const input = el('input');
    input.value = s.name || '';
    input.placeholder = baseName(s.workingDir);
    input.autocomplete = 'off';
    const save = async () => {
      try {
        await api(`/api/sessions/${encodeURIComponent(s.id)}/name`, {
          method: 'PUT',
          body: { name: input.value.trim() },
        });
        closeSheet();
        refreshSessions();
      } catch (e) {
        toast(`Rename failed: ${e.message}`);
      }
    };
    input.addEventListener('keydown', (ev) => ev.key === 'Enter' && (ev.preventDefault(), save()));
    const actions = el('div', 'sheet-actions');
    actions.append(sheetButton('Cancel', 'btn ghost', closeSheet), sheetButton('Save', 'btn primary', save));
    showSheet(...sheetHead('Rename'), input, actions);
    setTimeout(() => input.focus(), 50);
  }

  /** Why typing a command into this session now would go wrong, or ''. */
  function typingBlock(s) {
    if (exited(s)) return 'The agent has exited';
    if (s.isWorking) return 'Wait until the agent has finished its turn';
    if (state.menu?.sessionId === s.id || approvalFor(s.id)) return 'Answer the open question first';
    return '';
  }

  async function typeCommand(s, command) {
    if (state.current === s.id) await loadScreen();
    const block = typingBlock(state.sessions.get(s.id) || s);
    if (block) throw new Error(block);
    await api(`/api/sessions/${encodeURIComponent(s.id)}/input`, {
      method: 'POST',
      body: { input: `${command}\r`, useMux: true, clientId: state.clientId, seq: ++state.seq },
    });
  }

  function openModel(s) {
    const info = agentInfo(s.mode);
    const block = typingBlock(s);
    if (block) {
      toast(block);
      return;
    }
    // Both CLIs save an in-session switch as their default for new sessions; the New chat
    // sheet's model applies to that session only. Say so before switching.
    const note = el(
      'p',
      'sheet-text',
      `${agentLabel(s.mode)} also saves this as its default for new sessions. To try a model for one session only, pick it when starting a new chat.`
    );
    const current = typeof s.displayModel === 'string' ? s.displayModel : s.displayModel?.model || '';
    if (info.switchVia.kind === 'picker') {
      // The agent draws its own menu; the chat's menu card answers it.
      const open = sheetButton(`Open ${agentLabel(s.mode)}'s model menu`, '', () => {
        closeSheet();
        go(`#/s/${s.id}`);
        typeCommand(s, info.switchVia.command)
          .then(() => setTimeout(loadScreen, 700))
          .catch((e) => toast(e.message));
      });
      const list = el('div', 'act-list');
      list.append(open);
      showSheet(...sheetHead('Change model', current ? `Now: ${current}` : ''), note, list, cancelButton());
      return;
    }
    const list = el('div', 'act-list');
    for (const m of info.models) {
      const now = current.toLowerCase();
      // The running model may be reported by id or by name ("Claude Sonnet 5.5").
      const on = now.includes(m.id.toLowerCase()) || (!!now && m.label.toLowerCase().startsWith(`${now} (`));
      list.append(
        sheetButton(m.label, on ? 'current' : '', async () => {
          try {
            await typeCommand(s, `${info.switchVia.command} ${m.id}`);
            closeSheet();
            toast(`Switching to ${m.label}`);
            setTimeout(refreshSessions, 1500);
          } catch (e) {
            toast(e.message);
          }
        })
      );
    }
    showSheet(...sheetHead('Change model', current ? `Now: ${current}` : ''), note, list, cancelButton());
  }

  async function restartSession(s) {
    closeSheet();
    try {
      await api(`/api/mobile/sessions/${encodeURIComponent(s.id)}/restart`, { method: 'POST', body: {} });
      toast('Restarting the agent');
      setTimeout(() => {
        refreshSessions();
        if (state.current === s.id) loadScreen();
      }, 1200);
    } catch (e) {
      toast(`Restart failed: ${e.message}`);
    }
  }

  function confirmClose(list) {
    const one = list.length === 1 ? list[0] : null;
    const title = one ? `Close “${one.name || baseName(one.workingDir)}”?` : `Close ${list.length} exited sessions?`;
    const busy = list.some((s) => s.isWorking);
    const text = one
      ? `${busy ? 'The agent is working right now. ' : ''}This stops the agent and removes the session from Codeman. The conversation stays in the agent's own history.`
      : 'This removes them from Codeman. Their conversations stay in the agents’ own history.';
    const go2 = sheetButton(one ? 'Close session' : 'Close all', 'danger', async () => {
      go2.disabled = true;
      let failed = 0;
      for (const s of list) {
        try {
          await api(`/api/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
        } catch {
          failed++;
        }
      }
      closeSheet();
      if (failed) toast(`${failed} could not be closed`);
      if (list.some((s) => s.id === state.current)) {
        state.gone = null;
        go('#/');
        closeChat();
      }
      refreshSessions();
    });
    showSheet(...sheetHead(title), el('p', 'sheet-text', text), el('div', 'act-list'), cancelButton());
    $('actBody').querySelector('.act-list').append(go2);
  }

  // ─── Live updates ───────────────────────────────────────────

  const refreshSessions = debounce(() => loadSessions().catch(() => {}), 400);
  const refreshApprovals = debounce(() => loadApprovals(), 300);

  function connect() {
    const es = new EventSource(`/api/events?sessions=__mobile_none__&clientId=${state.clientId}`);
    const conn = $('conn');
    es.addEventListener('open', () => {
      conn.classList.add('live');
      refreshSessions();
      refreshApprovals();
    });
    es.addEventListener('error', () => conn.classList.remove('live'));
    const sid = (d) => d?.sessionId || d?.id || d?.session?.id;
    const parse = (e) => {
      try {
        return e.data ? JSON.parse(e.data) : {};
      } catch {
        return {};
      }
    };
    es.addEventListener('init', (e) => {
      state.plan = parse(e).planUsage;
      renderUsage();
    });
    es.addEventListener('session:statusTelemetry', (e) => {
      state.plan = parse(e);
      renderUsage();
    });
    for (const name of ['session:created', 'session:deleted', 'session:exit', 'session:error', 'session:updated']) {
      es.addEventListener(name, () => refreshSessions());
    }
    for (const name of ['session:working', 'session:idle']) {
      es.addEventListener(name, (e) => {
        const d = parse(e);
        const id = sid(d);
        const s = state.sessions.get(id);
        if (s) {
          s.isWorking = name === 'session:working';
          if (s.isWorking && !state.turnStart.has(id)) state.turnStart.set(id, Date.now());
          if (!s.isWorking) state.turnStart.delete(id);
          s.lastActivityAt = Date.now();
          renderList();
        }
        if (id === state.current) {
          renderStatus();
          syncComposer();
          reloadChat();
        }
        refreshSessions();
      });
    }
    es.addEventListener('transcript:update', (e) => {
      if (sid(parse(e)) === state.current) reloadChat();
    });
    for (const name of [
      'approval:pending',
      'approval:updated',
      'approval:resolved',
      'hook:permission_prompt',
      'hook:elicitation_dialog',
      'hook:stop',
    ]) {
      es.addEventListener(name, () => refreshApprovals());
    }
  }

  // Transcripts without update events (Codex, OpenCode, previews) are polled while a turn runs.
  setInterval(() => {
    const s = state.sessions.get(state.current);
    if (s && !document.hidden && (s.isWorking || isPreview(s))) loadChat(false);
  }, 2500);
  // The final token count can land after the idle event, without a transcript update.
  setInterval(() => {
    const s = state.sessions.get(state.current);
    const source = planSource(s);
    if (!document.hidden && !exited(s) && !s.isWorking && source && source !== 'statusline') loadChat(false);
  }, 15000);
  setInterval(() => !document.hidden && renderList(), 30e3);
  setInterval(() => state.current && !document.hidden && loadScreen(), 2000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshSessions();
      refreshApprovals();
      if (state.current) loadChat(false);
    }
  });

  // ─── Files named in the chat ────────────────────────────────

  const FILE_EXT =
    'png|jpe?g|gif|webp|avif|svg|bmp|mp4|webm|mov|mp3|wav|ogg|m4a|pdf|docx|pptx|md|markdown|txt|log|csv|tsv|json|ya?ml|toml|ini|py|ipynb|js|mjs|cjs|ts|tsx|jsx|rs|go|c|h|cpp|hpp|java|sh|html|css|tex|bib|sql|jl|m';
  // A path or file name with a known extension, optionally followed by :line[:column].
  const PATH_RE = new RegExp(
    String.raw`(?<![\w/.~:@-])((?:~\/|\.{1,2}\/|\/)?(?:[\w.@%+=-]+\/)*[\w@%+=-][\w.@%+=-]*\.(?:${FILE_EXT}))(?::\d+(?::\d+)?)?(?![\w/-])`,
    'gi'
  );

  function pathButton(path, label) {
    const b = el('button', 'path', label);
    b.type = 'button';
    b.dataset.path = path;
    return b;
  }

  // Make the paths in a rendered message or tool card tappable. Web addresses stay links.
  function linkifyPaths(root) {
    for (const a of root.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (/^([a-z][\w+.-]*:|#|\/\/)/i.test(href)) continue;
      let path = href.replace(/[?#].*$/, '');
      try {
        path = decodeURIComponent(path);
      } catch {
        /* keep it as written */
      }
      a.replaceWith(pathButton(path.replace(/:\d+(:\d+)?$/, ''), a.textContent));
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.parentElement.closest('a, button')) nodes.push(n);
    }
    for (const node of nodes) {
      const text = node.nodeValue;
      const parts = [];
      let end = 0;
      for (const match of text.matchAll(PATH_RE)) {
        parts.push(text.slice(end, match.index), pathButton(match[1], match[0]));
        end = match.index + match[0].length;
      }
      if (parts.length) node.replaceWith(...parts, text.slice(end));
    }
    return root;
  }

  const fileKind = (path) => {
    const ext = path.split('.').pop().toLowerCase();
    if (/^(png|jpe?g|gif|webp|avif|svg|bmp)$/.test(ext)) return 'image';
    if (/^(mp4|webm|mov)$/.test(ext)) return 'video';
    if (/^(mp3|wav|ogg|m4a)$/.test(ext)) return 'audio';
    if (/^(pdf|docx|pptx)$/.test(ext)) return 'document';
    return /^(md|markdown)$/.test(ext) ? 'markdown' : 'text';
  };

  async function openFile(named) {
    const id = state.current;
    const s = state.sessions.get(id);
    if (!s) return;
    const path = state.home ? named.replace(/^~(?=\/)/, state.home) : named;
    const base = `/api/sessions/${encodeURIComponent(id)}`;
    const query = `path=${encodeURIComponent(path)}`;
    const kind = fileKind(path);
    const head = sheetHead(baseName(path), named);
    showSheet(...head, el('p', 'sheet-text', 'Loading…'), cancelButton('Close'));
    const wanted = $('actBody').firstChild;
    try {
      let raw = `${base}/file-raw?${query}`;
      let preview = `${base}/file-preview?${query}`;
      let text = null;
      let truncated = false;
      try {
        // Also proves the file is there: a media element only shows a broken icon.
        const data = await api(`${base}/file-content?${query}&lines=2000`);
        text = data?.content ?? null;
        truncated = !!data?.truncated;
      } catch (err) {
        // Outside the session's folder (a plot in /tmp): the desktop viewer's way in.
        if (!/^(\/|~)/.test(path)) throw err;
        const record = await api(`${base}/attachments`, { method: 'POST', body: { path, notify: false } });
        raw = record.rawUrl || `${base}/attachments/${record.attachmentId}/raw`;
        preview = record.previewUrl || raw;
        if (kind === 'text' || kind === 'markdown') text = await (await fetch(raw)).text();
      }
      if ($('actBody').firstChild !== wanted) return;
      let body;
      if (kind === 'image') {
        body = el('img', 'file-media');
        body.src = raw;
        body.alt = baseName(path);
      } else if (kind === 'video' || kind === 'audio') {
        body = el(kind, 'file-media');
        body.src = raw;
        body.controls = true;
        body.playsInline = true;
      } else if (kind === 'document') {
        // iOS shows only the first page of a framed PDF, so it opens on its own.
        body = el('p', 'sheet-text', 'Open it to read every page.');
      } else if (text === null) {
        body = el('p', 'sheet-text', 'This file has no text to show.');
      } else {
        body = kind === 'markdown' ? renderMarkdown(text) : el('pre', 'file-text', text);
      }
      const open = el('a', 'act', 'Open on its own');
      open.href = kind === 'document' && !path.toLowerCase().endsWith('.pdf') ? preview : raw;
      open.target = '_blank';
      open.rel = 'noopener';
      const extra = truncated ? [el('p', 'sheet-sub', 'Only the first 2000 lines are shown.')] : [];
      showSheet(...head, body, ...extra, open, cancelButton('Close'));
    } catch (err) {
      if ($('actBody').firstChild !== wanted) return;
      const why = /not found|404/i.test(err.message) ? 'No such file in this session’s folder.' : err.message;
      showSheet(...head, el('p', 'sheet-text', why), cancelButton('Close'));
    }
  }

  // ─── Commands ───────────────────────────────────────────────

  const MODE_KEY = { label: 'Switch mode (Shift+Tab)', key: '\x1b[Z' };
  const COMMANDS = {
    claude: [MODE_KEY, { send: '/compact' }, { send: '/context' }, { send: '/clear', confirm: true }],
    codex: [MODE_KEY, { send: '/compact' }, { send: '/status' }, { send: '/diff' }, { send: '/new', confirm: true }],
    antigravity: [{ send: '/compact' }, { send: '/diff' }, { send: '/rewind' }, { send: '/clear', confirm: true }],
    opencode: [
      { label: 'Switch agent: plan / build (Tab)', key: '\t' },
      { send: '/compact' },
      { send: '/undo' },
      { send: '/redo' },
      { send: '/new', confirm: true },
    ],
  };
  const commandSet = (s) => COMMANDS[planSource(s) === 'statusline' ? s?.mode : (planSource(s) ?? s?.mode)] || null;

  async function sendKeys(id, input, useMux) {
    await api(`/api/sessions/${encodeURIComponent(id)}/input`, { method: 'POST', body: { input, useMux } });
  }

  async function runCommand(id, command) {
    closeSheet();
    const block = composeBlock(state.sessions.get(id));
    if (block) return toast(block);
    try {
      if (command.key) {
        await sendKeys(id, command.key, false);
        // The CLI redraws its footer; say what it shows now.
        await new Promise((r) => setTimeout(r, 800));
        await loadScreen();
        const tail = state.screenText.split('\n').slice(-6).join('\n');
        const mode = /(plan mode|accept edits|auto mode|bypass permissions) on/i.exec(tail);
        toast(mode ? `Now: ${mode[1]}` : 'Mode switched');
      } else {
        await sendKeys(id, `${command.send}\r`, true);
        toast(`Sent ${command.send}`);
        setTimeout(reloadChat, 1500);
      }
    } catch (e) {
      toast(`Not sent: ${e.message}`);
    }
  }

  async function openCommands() {
    const id = state.current;
    const s = state.sessions.get(id);
    const set = commandSet(s);
    if (!set) return;
    const list = el('div', 'act-list');
    for (const command of set) {
      list.append(
        sheetButton(command.label || command.send, '', () => {
          if (!command.confirm) return runCommand(id, command);
          showSheet(
            ...sheetHead(`Run ${command.send}?`, 'This starts a fresh conversation in this session.'),
            sheetButton(`Run ${command.send}`, 'danger', () => runCommand(id, command)),
            cancelButton()
          );
        })
      );
    }
    showSheet(...sheetHead('Commands'), list, cancelButton());
    let own = [];
    try {
      own = (await api(`/api/mobile/sessions/${encodeURIComponent(id)}/commands`))?.commands || [];
    } catch {
      /* the built-ins still work */
    }
    if (!own.length || !list.isConnected) return;
    const yours = el('div', 'act-list');
    for (const c of own) {
      // Into the box, not sent: most of these take arguments.
      yours.append(
        sheetButton(`/${c.name}`, '', () => {
          closeSheet();
          if (state.current !== id) return;
          const ta = $('input');
          ta.value = `/${c.name} ${ta.value}`;
          autosize();
          syncComposer();
          ta.focus();
        })
      );
    }
    list.after(el('p', 'field-label', 'Your commands and skills'), yours);
  }

  // ─── Notifications ──────────────────────────────────────────

  const NOTIFY_KEY = 'm:notify';
  // One banner per finished turn or request; the later "waiting for input" repeat is off.
  const NOTIFY_PREFS = { 'hook:idle_prompt': false, 'session:idle': true };
  const canNotify = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let worker = null;

  const vapidBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

  function showNotifyState(on) {
    const btn = $('notifyBtn');
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  }

  async function saveSubscription(sub) {
    const { endpoint, keys } = sub.toJSON();
    const data = await api('/api/push/subscribe', {
      method: 'POST',
      body: { endpoint, keys, userAgent: navigator.userAgent.slice(0, 500), pushPreferences: NOTIFY_PREFS },
    });
    localStorage.setItem(NOTIFY_KEY, data.id);
  }

  async function initNotifications() {
    if (!canNotify()) return;
    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data?.type === 'notification-click' && ev.data.sessionId) go(`#/s/${ev.data.sessionId}`);
    });
    try {
      worker = await navigator.serviceWorker.register('/sw.js', { scope: '/m/' });
      const sub = await worker.pushManager.getSubscription();
      if (!sub || !localStorage.getItem(NOTIFY_KEY)) return;
      // Again on each load: the server drops a subscription the push service has refused.
      await saveSubscription(sub);
      showNotifyState(true);
    } catch {
      /* no worker here (plain http): the button says why */
    }
  }

  async function toggleNotifications() {
    if (!canNotify() || !worker) {
      toast(
        /iP(hone|ad|od)|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1
          ? 'First add this page to your Home Screen (Share menu), then open it from there.'
          : 'This browser cannot receive notifications here.'
      );
      return;
    }
    const btn = $('notifyBtn');
    btn.disabled = true;
    try {
      if (btn.classList.contains('on')) {
        await (await worker.pushManager.getSubscription())?.unsubscribe();
        const saved = localStorage.getItem(NOTIFY_KEY);
        localStorage.removeItem(NOTIFY_KEY);
        showNotifyState(false);
        if (saved) await api(`/api/push/subscribe/${encodeURIComponent(saved)}`, { method: 'DELETE' }).catch(() => {});
        toast('Notifications off');
      } else {
        // First, while the tap still counts as the user's gesture.
        if ((await Notification.requestPermission()) !== 'granted') {
          toast('Notifications are blocked for this app in the device settings.');
          return;
        }
        const { publicKey } = await api('/api/push/vapid-key');
        const sub = await worker.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: vapidBytes(publicKey),
        });
        await saveSubscription(sub);
        showNotifyState(true);
        toast('Notifications on');
      }
    } catch (e) {
      toast(`Notifications failed: ${e.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  // ─── Routing and layout ─────────────────────────────────────

  function go(hash) {
    if (location.hash === hash) route();
    else location.hash = hash;
  }

  function route() {
    const m = /^#\/s\/([\w-]+)/.exec(location.hash);
    if (m) {
      $('app').dataset.view = 'chat';
      if (state.current !== m[1]) openChat(m[1]);
      requestAnimationFrame(autosize);
    } else {
      $('app').dataset.view = 'list';
      if (window.matchMedia('(max-width: 819px)').matches) closeChat();
    }
  }

  // iOS Safari shrinks only the visual viewport under the keyboard: size the app to it.
  // A Home Screen app on iOS can report a viewport short by the status bar, which left a
  // gap under the message box. There, believe it only while typing (the keyboard).
  const standalone = () => navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const typing = () => !!document.activeElement?.matches('textarea, input, select');

  function fitViewport() {
    if (standalone() && !typing()) {
      document.documentElement.style.removeProperty('--app-h');
      $('app').style.top = '0px';
      return;
    }
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', `${Math.round(h)}px`);
    if (vv) $('app').style.top = `${Math.round(vv.offsetTop)}px`;
  }

  async function init() {
    window.visualViewport?.addEventListener('resize', fitViewport);
    window.visualViewport?.addEventListener('scroll', fitViewport);
    document.addEventListener('focusin', fitViewport);
    // After the focus has moved on, so that going from one field to another does not jump.
    document.addEventListener('focusout', () => setTimeout(fitViewport, 50));
    fitViewport();

    // The whole title block, so the small line need not be hit.
    document.querySelector('.chat-title').addEventListener('click', () => !$('usage').hidden && showUsage());
    $('newBtn').addEventListener('click', openNew);
    $('newForm').addEventListener('submit', (ev) => {
      if (ev.submitter?.value === 'cancel') return;
      startNew(ev);
    });
    $('backBtn').addEventListener('click', () => go('#/'));
    $('moreBtn').addEventListener('click', () => state.current && openActions(state.current));
    $('cleanupBtn').addEventListener('click', () =>
      confirmClose([...state.sessions.values()].filter((s) => exited(s) && !s.isWorking))
    );
    $('actSheet').addEventListener('click', (ev) => ev.target === $('actSheet') && closeSheet());
    $('newSheet').addEventListener('click', (ev) => ev.target === $('newSheet') && $('newSheet').close());
    $('dirInput').addEventListener('change', () => {
      const v = $('dirInput')
        .value.trim()
        .replace(/^~(?=\/|$)/, state.home || '~');
      if (v.startsWith('/')) browse(v);
    });
    $('composer').addEventListener('submit', (ev) => {
      ev.preventDefault();
      send();
    });
    $('stopBtn').addEventListener('click', stop);
    $('micBtn').addEventListener('click', toggleDictation);
    $('cmdBtn').addEventListener('click', openCommands);
    $('notifyBtn').addEventListener('click', toggleNotifications);
    for (const id of ['threadInner', 'actBody']) {
      $(id).addEventListener('click', (ev) => {
        const path = ev.target.closest('.path')?.dataset.path;
        if (path) openFile(path);
      });
    }
    initNotifications();
    document.addEventListener('visibilitychange', () => document.hidden && endDictation());
    initDictation();
    const ta = $('input');
    ta.addEventListener('paste', pasteImages);
    ta.addEventListener('input', () => {
      autosize();
      syncComposer();
    });
    ta.addEventListener('keydown', (ev) => {
      // Enter sends on a hardware keyboard; Shift+Enter (and the phone's return key) adds a line.
      const touch = window.matchMedia('(pointer: coarse)').matches;
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && !touch) {
        ev.preventDefault();
        send();
      }
    });
    ta.addEventListener('focus', () => setTimeout(() => nearBottom() || scrollToBottom(), 300));
    window.addEventListener('hashchange', route);

    try {
      state.config = await api('/api/mobile/config');
    } catch {
      /* defaults: no chat modes */
    }
    await Promise.all([loadSessions().catch((e) => toast(`Could not load sessions: ${e.message}`)), loadApprovals()]);
    route();
    connect();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
