'use strict';

// ─── State ────────────────────────────────────────────────────────
const state = {
  currentPage: 'dashboard',
  goals: { shortTerm: [], longTerm: [] },
  tasks: [],
  stats: { streaks: { currentStreak: 0 }, goalProgress: {}, topPriorityTasks: [] },
  chatHistory: [],
  filter: 'all',
  theme: localStorage.getItem('theme') || 'light',
  busy: {}
};

// ─── Pomodoro State ───────────────────────────────────────────────
const pom = {
  phase: 'focus',       // 'focus' | 'short-break' | 'long-break'
  running: false,
  secondsLeft: 25 * 60,
  sessionsDone: 0,      // focus sessions completed
  intervalId: null,
  linkedTaskId: null,
  get focusMin()  { return parseInt(document.getElementById('pom-focus-min')?.value) || 25; },
  get breakMin()  { return parseInt(document.getElementById('pom-break-min')?.value) || 5; },
  get longMin()   { return parseInt(document.getElementById('pom-long-min')?.value) || 15; },
};

// ─── API Layer ────────────────────────────────────────────────────
const api = {
  async get(path) {
    const r = await fetch(path);
    if (!r.ok) { const t = await r.text(); throw new Error(t); }
    return r.json();
  },
  async post(path, body) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok) { const t = await r.text(); throw new Error(t); }
    return r.json();
  },
  async patch(path, body) {
    const r = await fetch(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok) { const t = await r.text(); throw new Error(t); }
    return r.json();
  },
  async del(path) {
    const r = await fetch(path, { method: 'DELETE' });
    if (!r.ok) { const t = await r.text(); throw new Error(t); }
    return r.json();
  },
  // Streaming SSE via fetch + ReadableStream (supports POST)
  async stream(path, body, onChunk) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok) { const t = await r.text(); throw new Error(t); }
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const payload = JSON.parse(line.slice(6));
        if (payload.type === 'chunk') onChunk(payload.text);
        if (payload.type === 'done')  return payload;
        if (payload.type === 'error') throw new Error(payload.message);
      }
    }
  }
};

// ─── Helpers ──────────────────────────────────────────────────────
function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function fmtDeadline(iso) {
  if (!iso) return '';
  return `Due ${fmtDate(iso)}`;
}
function priorityColor(p) {
  return { 5: '#ef4444', 4: '#f97316', 3: '#eab308', 2: '#22d3ee', 1: '#6b7280' }[p] || '#6b7280';
}
function goalName(goalId) {
  const all = [...state.goals.shortTerm, ...state.goals.longTerm];
  const g = all.find(g => g.id === goalId);
  return g ? g.text : '';
}
function setBusy(key, busy) {
  state.busy[key] = busy;
  const el = document.getElementById(key);
  if (el) el.disabled = busy;
}

// ─── Navigation ───────────────────────────────────────────────────
function navigate(page) {
  state.currentPage = page;
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-links li').forEach(l => l.classList.remove('active'));
  const pageEl = document.getElementById(`page-${page}`);
  const navEl = document.querySelector(`[data-page="${page}"]`);
  if (pageEl) pageEl.classList.add('active');
  if (navEl) navEl.classList.add('active');
  // Close sidebar on mobile
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebar-overlay').classList.remove('open');
  renderPage(page);
}

function renderPage(page) {
  switch (page) {
    case 'dashboard':  renderDashboard(); break;
    case 'goals':      renderGoals(); break;
    case 'tasks':      renderTasks(); break;
    case 'matrix':     renderMatrix(); break;
    case 'daily-plan': renderDailyPlan(); break;
    case 'chat':       renderChat(); break;
  }
}

// ─── Dashboard ────────────────────────────────────────────────────
function renderDashboard() {
  const s = state.stats;
  document.getElementById('stat-pending').textContent   = s.pendingTasks ?? '—';
  document.getElementById('stat-done-today').textContent = s.completedToday ?? '—';
  document.getElementById('stat-streak').textContent    = s.streaks?.currentStreak ?? 0;
  const totalGoals = (state.goals.shortTerm?.length || 0) + (state.goals.longTerm?.length || 0);
  document.getElementById('stat-goals').textContent     = totalGoals;

  // Date chip
  const dc = document.getElementById('dashboard-date');
  if (dc) dc.textContent = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  // Top tasks
  const list = document.getElementById('today-tasks-list');
  const empty = document.getElementById('today-tasks-empty');
  const tasks = s.topPriorityTasks || [];
  list.innerHTML = '';
  tasks.forEach(t => list.appendChild(buildTaskItem(t, true)));
  empty.style.display = tasks.length ? 'none' : 'block';

  // Goal progress
  const pbContainer = document.getElementById('goal-progress-bars');
  const pbEmpty = document.getElementById('goal-progress-empty');
  pbContainer.innerHTML = '';
  const allGoals = [...(state.goals.shortTerm || []), ...(state.goals.longTerm || [])];
  if (!allGoals.length) {
    pbEmpty.style.display = 'block';
  } else {
    pbEmpty.style.display = 'none';
    allGoals.forEach(g => {
      const prog = s.goalProgress?.[g.id] || { pct: 0, completed: 0, total: 0 };
      const div = document.createElement('div');
      div.className = 'progress-item';
      div.innerHTML = `
        <div class="progress-label">
          <span>${escHtml(g.text)}</span>
          <span>${prog.completed}/${prog.total} tasks (${prog.pct}%)</span>
        </div>
        <div class="progress-bar">
          <div class="progress-fill" style="width:${prog.pct}%"></div>
        </div>`;
      pbContainer.appendChild(div);
    });
  }
}

// ─── Goals ────────────────────────────────────────────────────────
function renderGoals() {
  renderGoalList('short');
  renderGoalList('long');
  updateGoalDropdown();
}

function renderGoalList(type) {
  const key = type === 'short' ? 'shortTerm' : 'longTerm';
  const list = document.getElementById(`${type}-goals-list`);
  const empty = document.getElementById(`${type}-goals-empty`);
  const goals = state.goals[key] || [];
  list.innerHTML = '';
  goals.forEach(g => {
    const li = document.createElement('li');
    li.className = 'goal-item';
    li.innerHTML = `
      <div class="goal-item-text">
        <div>${escHtml(g.text)}</div>
        ${g.deadline ? `<div class="goal-item-deadline">${fmtDeadline(g.deadline)}</div>` : ''}
      </div>
      <button class="btn-icon" data-del-goal="${key}/${g.id}" title="Delete">🗑</button>`;
    list.appendChild(li);
  });
  empty.style.display = goals.length ? 'none' : 'block';
}

function updateGoalDropdown() {
  const sel = document.getElementById('task-goal-link');
  if (!sel) return;
  const current = sel.value;
  sel.innerHTML = '<option value="">— none —</option>';
  const groups = [
    { label: 'Short-Term', goals: state.goals.shortTerm },
    { label: 'Long-Term',  goals: state.goals.longTerm  }
  ];
  groups.forEach(({ label, goals }) => {
    if (!goals.length) return;
    const og = document.createElement('optgroup');
    og.label = label;
    goals.forEach(g => {
      const o = document.createElement('option');
      o.value = g.id;
      o.textContent = g.text.length > 40 ? g.text.slice(0, 40) + '…' : g.text;
      if (g.id === current) o.selected = true;
      og.appendChild(o);
    });
    sel.appendChild(og);
  });
}

// ─── Tasks ────────────────────────────────────────────────────────
function renderTasks() {
  let tasks = [...state.tasks];
  if (state.filter === 'pending') tasks = tasks.filter(t => !t.completed);
  if (state.filter === 'done')    tasks = tasks.filter(t => t.completed);
  tasks.sort((a, b) => b.priority - a.priority);

  const list  = document.getElementById('tasks-list');
  const empty = document.getElementById('tasks-empty');
  list.innerHTML = '';
  tasks.forEach(t => list.appendChild(buildTaskItem(t)));
  empty.style.display = tasks.length ? 'none' : 'block';
  updateGoalDropdown();
}

function buildTaskItem(task, compact = false) {
  const li = document.createElement('li');
  li.className = `task-item${task.completed ? ' completed' : ''}`;
  li.dataset.priority = task.priority;
  li.dataset.id = task.id;

  const checkLabel = task.completed ? '✓' : '';
  const gName = task.goalId ? goalName(task.goalId) : '';

  li.innerHTML = `
    <div class="task-checkbox" data-toggle="${task.id}" title="${task.completed ? 'Mark incomplete' : 'Mark complete'}">${checkLabel}</div>
    <div class="task-body">
      <div class="task-text">${escHtml(task.text)}</div>
      <div class="task-meta">
        ${task.estimatedMinutes ? `<span class="task-mins">⏱ ${task.estimatedMinutes}m</span>` : ''}
        ${task.dueDate ? `<span class="task-due">📅 ${fmtDate(task.dueDate)}</span>` : ''}
        ${gName ? `<span class="task-goal-link">🎯 ${escHtml(gName)}</span>` : ''}
        ${(task.tags || []).map(t => `<span class="task-tag">${escHtml(t)}</span>`).join('')}
      </div>
    </div>
    ${!compact ? `<div class="task-actions">
      <button class="btn-icon" data-del-task="${task.id}" title="Delete">🗑</button>
    </div>` : ''}`;
  return li;
}

// ─── Daily Plan ───────────────────────────────────────────────────
function renderDailyPlan() {
  const chip = document.getElementById('plan-date-chip');
  if (chip) chip.textContent = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

function renderPlanOutput(planData) {
  const out = document.getElementById('daily-plan-output');
  out.innerHTML = '';

  const summary = document.createElement('div');
  summary.className = 'plan-summary';
  summary.innerHTML = `
    <div class="plan-summary-text">${escHtml(planData.summary || '')}</div>
    <div class="plan-advice">💡 ${escHtml(planData.advice || '')}</div>`;
  out.appendChild(summary);

  const timeline = document.createElement('ul');
  timeline.className = 'timeline';
  (planData.plan || []).forEach(block => {
    const li = document.createElement('li');
    li.className = 'time-block';
    const typeClass = `type-${(block.type || 'admin').replace(/\s+/g, '-')}`;
    li.innerHTML = `
      <div class="time-range">${escHtml(block.startTime)} – ${escHtml(block.endTime)}</div>
      <div class="block-body">
        <div class="block-activity">${escHtml(block.activity)}</div>
        ${block.notes ? `<div class="block-notes">${escHtml(block.notes)}</div>` : ''}
      </div>
      <span class="block-type ${typeClass}">${escHtml(block.type || 'admin')}</span>
      ${block.taskId ? `<button class="btn-icon" data-complete-task="${block.taskId}" title="Mark complete">✓</button>` : ''}`;
    timeline.appendChild(li);
  });
  out.appendChild(timeline);
}

// ─── Eisenhower Matrix ────────────────────────────────────────────
function renderMatrix() {
  const pending = state.tasks.filter(t => !t.completed);

  // Q1: urgent + important | Q2: !urgent + important
  // Q3: urgent + !important | Q4: !urgent + !important
  const quadrants = {
    q1: pending.filter(t => t.urgent && t.important),
    q2: pending.filter(t => !t.urgent && t.important),
    q3: pending.filter(t => t.urgent && !t.important),
    q4: pending.filter(t => !t.urgent && !t.important)
  };

  ['q1','q2','q3','q4'].forEach(q => {
    const list  = document.getElementById(`m${q}-list`);
    const empty = document.getElementById(`m${q}-empty`);
    list.innerHTML = '';
    quadrants[q].forEach(t => list.appendChild(buildMatrixTaskItem(t)));
    empty.style.display = quadrants[q].length ? 'none' : 'block';
  });

  updatePomTaskSelect();
}

function buildMatrixTaskItem(task) {
  const li = document.createElement('li');
  li.className = `matrix-task-item${task.completed ? ' completed' : ''}`;
  li.dataset.id = task.id;
  const poms = task.pomodoroCount || 0;
  li.innerHTML = `
    <div class="task-checkbox" data-toggle="${task.id}">${task.completed ? '✓' : ''}</div>
    <span class="task-text">${escHtml(task.text)}</span>
    ${poms ? `<span class="task-tag">🍅×${poms}</span>` : ''}
    <button class="pom-matrix-btn" data-pom-task="${task.id}" title="Start Pomodoro for this task">🍅</button>`;
  return li;
}

// ─── Pomodoro ─────────────────────────────────────────────────────
function pomFmt(seconds) {
  const m = String(Math.floor(seconds / 60)).padStart(2, '0');
  const s = String(seconds % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function pomUpdateUI() {
  const timerEl  = document.getElementById('pom-timer');
  const modeEl   = document.getElementById('pom-mode');
  const startBtn = document.getElementById('pom-start');
  const dotsEl   = document.getElementById('pom-dots');
  const widget   = document.getElementById('pomodoro-widget');

  if (timerEl) timerEl.textContent = pomFmt(pom.secondsLeft);

  const modeLabels = { 'focus': '🍅 Focus', 'short-break': '☕ Short Break', 'long-break': '🛋 Long Break' };
  if (modeEl) modeEl.textContent = modeLabels[pom.phase];

  if (timerEl) {
    timerEl.className = 'pom-timer';
    if (pom.running && pom.phase === 'focus') timerEl.classList.add('running');
    if (pom.phase !== 'focus') timerEl.classList.add('break-time');
  }

  if (startBtn) startBtn.textContent = pom.running ? '⏸ Pause' : '▶ Start';
  if (widget) {
    widget.classList.toggle('running', pom.running && pom.phase === 'focus');
  }

  // Session dots (4 dots per cycle)
  if (dotsEl) {
    dotsEl.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const dot = document.createElement('div');
      dot.className = 'pom-dot' + (i < (pom.sessionsDone % 4) ? ' done' : '');
      dotsEl.appendChild(dot);
    }
  }

  // Task label
  const labelEl = document.getElementById('pom-task-label');
  if (labelEl) {
    if (pom.linkedTaskId) {
      const t = state.tasks.find(t => t.id === pom.linkedTaskId);
      labelEl.textContent = t ? t.text : 'No task selected';
    } else {
      labelEl.textContent = 'No task selected';
    }
  }

  // Page title
  if (pom.running) {
    document.title = `${pomFmt(pom.secondsLeft)} · ${pom.phase === 'focus' ? '🍅 Focus' : '☕ Break'}`;
  } else {
    document.title = 'AI Time Agent';
  }
}

function pomTick() {
  if (pom.secondsLeft > 0) {
    pom.secondsLeft--;
    pomUpdateUI();
  } else {
    pomPhaseComplete();
  }
}

function pomPhaseComplete() {
  clearInterval(pom.intervalId);
  pom.running = false;

  // Browser notification
  if (Notification.permission === 'granted') {
    if (pom.phase === 'focus') {
      new Notification('🍅 Pomodoro Complete!', { body: 'Time for a break. Great work!' });
    } else {
      new Notification('☕ Break over!', { body: 'Ready to focus again?' });
    }
  }

  // Increment pomodoro count on linked task after focus session
  if (pom.phase === 'focus' && pom.linkedTaskId) {
    const task = state.tasks.find(t => t.id === pom.linkedTaskId);
    if (task) {
      const newCount = (task.pomodoroCount || 0) + 1;
      api.patch(`/api/tasks/${pom.linkedTaskId}`, { pomodoroCount: newCount })
        .then(updated => {
          const idx = state.tasks.findIndex(t => t.id === pom.linkedTaskId);
          if (idx >= 0) state.tasks[idx] = updated;
          if (state.currentPage === 'matrix') renderMatrix();
        }).catch(() => {});
    }
  }

  // Advance phase
  if (pom.phase === 'focus') {
    pom.sessionsDone++;
    pom.phase = pom.sessionsDone % 4 === 0 ? 'long-break' : 'short-break';
    pom.secondsLeft = (pom.phase === 'long-break' ? pom.longMin : pom.breakMin) * 60;
  } else {
    pom.phase = 'focus';
    pom.secondsLeft = pom.focusMin * 60;
  }

  pomUpdateUI();
}

function pomStart() {
  if (pom.running) {
    clearInterval(pom.intervalId);
    pom.running = false;
  } else {
    // Request notification permission on first start
    if (Notification.permission === 'default') Notification.requestPermission();
    pom.running = true;
    pom.intervalId = setInterval(pomTick, 1000);
  }
  pomUpdateUI();
}

function pomReset() {
  clearInterval(pom.intervalId);
  pom.running = false;
  pom.secondsLeft = pom.focusMin * 60;
  pomUpdateUI();
}

function pomSkip() {
  clearInterval(pom.intervalId);
  pom.running = false;
  pomPhaseComplete();
}

function updatePomTaskSelect() {
  const sel = document.getElementById('pom-task-select');
  if (!sel) return;
  const current = sel.value;
  sel.innerHTML = '<option value="">— link to task —</option>';
  state.tasks.filter(t => !t.completed).forEach(t => {
    const o = document.createElement('option');
    o.value = t.id;
    o.textContent = t.text.length > 28 ? t.text.slice(0, 28) + '…' : t.text;
    if (t.id === current || t.id === pom.linkedTaskId) o.selected = true;
    sel.appendChild(o);
  });
}

function pomLinkTask(taskId) {
  pom.linkedTaskId = taskId || null;
  const sel = document.getElementById('pom-task-select');
  if (sel) sel.value = taskId || '';
  pomReset();
  pomUpdateUI();
  // Expand widget if minimized
  document.getElementById('pomodoro-widget')?.classList.remove('minimized');
}

// ─── Chat ─────────────────────────────────────────────────────────
function renderChat() {
  // Only re-render from scratch on page load; streaming appends directly
}

function appendChatBubble(role, text) {
  const container = document.getElementById('chat-messages');
  const div = document.createElement('div');
  div.className = `chat-bubble bubble-${role}`;
  div.textContent = text;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return div;
}

// ─── Suggestions Rendering ────────────────────────────────────────
function renderSuggestions(data) {
  const panel   = document.getElementById('suggestions-panel');
  const insight = document.getElementById('suggestions-insight');
  const list    = document.getElementById('suggestions-list');

  insight.textContent = data.insight || '';
  list.innerHTML = '';

  (data.suggestions || []).forEach(s => {
    const li = document.createElement('li');
    li.className = 'suggestion-item';
    li.innerHTML = `
      <div class="suggestion-body">
        <div class="suggestion-text">${escHtml(s.text)}</div>
        <div class="suggestion-rationale">${escHtml(s.rationale || '')}</div>
        <div class="suggestion-meta">
          ${s.estimatedMinutes ? `<span class="task-mins">⏱ ${s.estimatedMinutes}m</span>` : ''}
          ${(s.tags || []).map(t => `<span class="task-tag">${escHtml(t)}</span>`).join('')}
        </div>
      </div>
      <button class="btn-add-suggestion">+ Add</button>`;

    li.querySelector('.btn-add-suggestion').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '✓ Added';
      try {
        const task = await api.post('/api/tasks', {
          text: s.text,
          priority: s.priority || 3,
          estimatedMinutes: s.estimatedMinutes,
          tags: s.tags || []
        });
        state.tasks.push(task);
        if (state.currentPage === 'tasks') renderTasks();
        if (state.currentPage === 'dashboard') await refreshStats();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '+ Add';
        alert('Error adding task: ' + err.message);
      }
    });

    list.appendChild(li);
  });

  panel.style.display = 'block';
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ─── Refresh helpers ──────────────────────────────────────────────
async function refreshAll() {
  const [goals, tasks, stats] = await Promise.all([
    api.get('/api/goals'),
    api.get('/api/tasks'),
    api.get('/api/stats')
  ]);
  state.goals = goals;
  state.tasks = tasks;
  state.stats = stats;
  updateStreakDisplay();
  updatePomTaskSelect();
}

async function refreshStats() {
  state.stats = await api.get('/api/stats');
  updateStreakDisplay();
}

function updateStreakDisplay() {
  const streak = state.stats?.streaks?.currentStreak || 0;
  const el = document.getElementById('streak-count');
  if (el) el.textContent = streak;
  const sideEl = document.getElementById('streak-display');
  if (sideEl) sideEl.title = `Longest: ${state.stats?.streaks?.longestStreak || 0} days`;
}

// ─── XSS protection ───────────────────────────────────────────────
function escHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Event Delegation & Bindings ──────────────────────────────────
function bindEvents() {

  // Sidebar navigation
  document.querySelectorAll('.nav-links li').forEach(li => {
    li.addEventListener('click', () => navigate(li.dataset.page));
  });

  // Hamburger menu (mobile)
  document.getElementById('hamburger').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('sidebar-overlay').classList.toggle('open');
  });
  document.getElementById('sidebar-overlay').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-overlay').classList.remove('open');
  });

  // Theme toggle
  document.getElementById('theme-toggle').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', state.theme);
    document.documentElement.setAttribute('data-theme', state.theme);
    document.getElementById('theme-toggle').textContent = state.theme === 'dark' ? '🌙' : '☀️';
  });

  // ── Goals forms ──
  document.getElementById('add-short-goal-form').addEventListener('submit', async e => {
    e.preventDefault();
    const text = document.getElementById('short-goal-input').value.trim();
    const deadline = document.getElementById('short-goal-deadline').value || null;
    if (!text) return;
    try {
      const goal = await api.post('/api/goals', { type: 'shortTerm', text, deadline });
      state.goals.shortTerm.push(goal);
      document.getElementById('short-goal-input').value = '';
      document.getElementById('short-goal-deadline').value = '';
      renderGoals();
      await refreshStats();
    } catch (err) { alert('Error: ' + err.message); }
  });

  document.getElementById('add-long-goal-form').addEventListener('submit', async e => {
    e.preventDefault();
    const text = document.getElementById('long-goal-input').value.trim();
    const deadline = document.getElementById('long-goal-deadline').value || null;
    if (!text) return;
    try {
      const goal = await api.post('/api/goals', { type: 'longTerm', text, deadline });
      state.goals.longTerm.push(goal);
      document.getElementById('long-goal-input').value = '';
      document.getElementById('long-goal-deadline').value = '';
      renderGoals();
      await refreshStats();
    } catch (err) { alert('Error: ' + err.message); }
  });

  // ── Task form ──
  document.getElementById('add-task-form').addEventListener('submit', async e => {
    e.preventDefault();
    const text      = document.getElementById('task-input').value.trim();
    const priority  = Number(document.getElementById('task-priority').value);
    const minutes   = document.getElementById('task-minutes').value;
    const due       = document.getElementById('task-due').value || null;
    const goalId    = document.getElementById('task-goal-link').value || null;
    const urgent    = document.getElementById('task-urgent').checked;
    const important = document.getElementById('task-important').checked;
    if (!text) return;
    try {
      const task = await api.post('/api/tasks', {
        text, priority,
        estimatedMinutes: minutes ? Number(minutes) : null,
        dueDate: due, goalId, urgent, important
      });
      state.tasks.push(task);
      document.getElementById('task-input').value = '';
      document.getElementById('task-minutes').value = '';
      document.getElementById('task-due').value = '';
      document.getElementById('task-urgent').checked = false;
      document.getElementById('task-important').checked = false;
      updateQuadrantPreview();
      renderTasks();
      await refreshStats();
    } catch (err) { alert('Error: ' + err.message); }
  });

  // ── Quadrant preview on task form ──
  function updateQuadrantPreview() {
    const u = document.getElementById('task-urgent')?.checked;
    const i = document.getElementById('task-important')?.checked;
    const el = document.getElementById('quadrant-preview');
    if (!el) return;
    if (u && i)  { el.textContent = 'Q1 · Do First';  el.style.color = 'var(--danger)'; }
    else if (!u && i) { el.textContent = 'Q2 · Schedule'; el.style.color = 'var(--accent)'; }
    else if (u && !i) { el.textContent = 'Q3 · Delegate'; el.style.color = 'var(--warning)'; }
    else              { el.textContent = 'Q4 · Eliminate';el.style.color = 'var(--p1)'; }
  }
  document.getElementById('task-urgent')?.addEventListener('change', updateQuadrantPreview);
  document.getElementById('task-important')?.addEventListener('change', updateQuadrantPreview);

  // ── Filter buttons ──
  document.querySelectorAll('.filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.filter = btn.dataset.filter;
      renderTasks();
    });
  });

  // ── AI Suggest ──
  document.getElementById('btn-ai-suggest').addEventListener('click', async () => {
    setBusy('btn-ai-suggest', true);
    document.getElementById('btn-ai-suggest').textContent = '✨ Thinking…';
    try {
      const data = await api.post('/api/ai/suggest', {});
      renderSuggestions(data);
    } catch (err) { alert('AI error: ' + err.message); }
    finally {
      setBusy('btn-ai-suggest', false);
      document.getElementById('btn-ai-suggest').textContent = '✨ AI Suggest';
    }
  });

  document.getElementById('close-suggestions').addEventListener('click', () => {
    document.getElementById('suggestions-panel').style.display = 'none';
  });

  // ── AI Prioritize ──
  document.getElementById('btn-ai-prioritize').addEventListener('click', async () => {
    setBusy('btn-ai-prioritize', true);
    document.getElementById('btn-ai-prioritize').textContent = '⚡ Prioritizing…';
    try {
      const result = await api.post('/api/ai/prioritize', {});
      // Refresh tasks to show new priorities
      state.tasks = await api.get('/api/tasks');
      renderTasks();
      if (result.insight) {
        alert(`AI Insight:\n\n${result.insight}`);
      }
    } catch (err) { alert('AI error: ' + err.message); }
    finally {
      setBusy('btn-ai-prioritize', false);
      document.getElementById('btn-ai-prioritize').textContent = '⚡ AI Prioritize';
    }
  });

  // ── Generate Daily Plan ──
  document.getElementById('btn-generate-plan').addEventListener('click', async () => {
    setBusy('btn-generate-plan', true);
    const status = document.getElementById('plan-status');
    const output = document.getElementById('daily-plan-output');
    status.style.display = 'flex';
    output.innerHTML = '';

    try {
      const result = await api.post('/api/ai/daily-plan', {
        wakeTime: document.getElementById('wake-time').value,
        sleepTime: document.getElementById('sleep-time').value,
        focusHours: document.getElementById('focus-hours').value
      });
      renderPlanOutput(result);
    } catch (err) {
      output.innerHTML = `<p style="color:var(--danger)">Error: ${escHtml(err.message)}</p>`;
    } finally {
      status.style.display = 'none';
      setBusy('btn-generate-plan', false);
    }
  });

  // ── Chat ──
  document.getElementById('chat-form').addEventListener('submit', async e => {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    input.style.height = '';

    appendChatBubble('user', text);
    state.chatHistory.push({ role: 'user', content: text });

    const assistantBubble = appendChatBubble('assistant', '');
    assistantBubble.classList.add('streaming');

    const btn = document.querySelector('#chat-form button[type="submit"]');
    if (btn) btn.disabled = true;

    let fullText = '';
    try {
      await api.stream('/api/ai/chat', {
        messages: state.chatHistory.slice(-20),
        includeContext: document.getElementById('chat-include-context').checked
      }, (chunk) => {
        fullText += chunk;
        assistantBubble.textContent = fullText;
        const container = document.getElementById('chat-messages');
        container.scrollTop = container.scrollHeight;
      });

      assistantBubble.classList.remove('streaming');
      state.chatHistory.push({ role: 'assistant', content: fullText });
    } catch (err) {
      assistantBubble.classList.remove('streaming');
      assistantBubble.textContent = `Error: ${err.message}`;
      assistantBubble.style.color = 'var(--danger)';
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Auto-resize chat textarea
  document.getElementById('chat-input').addEventListener('input', function () {
    this.style.height = 'auto';
    this.style.height = Math.min(this.scrollHeight, 140) + 'px';
  });

  // ── Event delegation for dynamic elements ──
  document.addEventListener('click', async e => {

    // Delete goal
    const delGoal = e.target.closest('[data-del-goal]');
    if (delGoal) {
      const [type, id] = delGoal.dataset.delGoal.split('/');
      if (!confirm('Delete this goal?')) return;
      try {
        await api.del(`/api/goals/${type}/${id}`);
        state.goals[type] = state.goals[type].filter(g => g.id !== id);
        renderGoals();
        await refreshStats();
      } catch (err) { alert('Error: ' + err.message); }
      return;
    }

    // Delete task
    const delTask = e.target.closest('[data-del-task]');
    if (delTask) {
      const id = delTask.dataset.delTask;
      if (!confirm('Delete this task?')) return;
      try {
        await api.del(`/api/tasks/${id}`);
        state.tasks = state.tasks.filter(t => t.id !== id);
        renderTasks();
        await refreshStats();
      } catch (err) { alert('Error: ' + err.message); }
      return;
    }

    // Toggle task completion
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const id = toggle.dataset.toggle;
      const task = state.tasks.find(t => t.id === id);
      if (!task) return;
      try {
        const updated = await api.patch(`/api/tasks/${id}`, { completed: !task.completed });
        const idx = state.tasks.findIndex(t => t.id === id);
        if (idx >= 0) state.tasks[idx] = updated;
        renderTasks();
        await refreshStats();
        if (state.currentPage === 'dashboard') renderDashboard();
      } catch (err) { alert('Error: ' + err.message); }
      return;
    }

    // Complete task from daily plan
    const completeTask = e.target.closest('[data-complete-task]');
    if (completeTask) {
      const id = completeTask.dataset.completeTask;
      const task = state.tasks.find(t => t.id === id);
      if (!task || task.completed) return;
      try {
        const updated = await api.patch(`/api/tasks/${id}`, { completed: true });
        const idx = state.tasks.findIndex(t => t.id === id);
        if (idx >= 0) state.tasks[idx] = updated;
        completeTask.textContent = '✓';
        completeTask.style.color = 'var(--success)';
        completeTask.disabled = true;
        await refreshStats();
      } catch (err) { alert('Error: ' + err.message); }
      return;
    }

    // Start Pomodoro for a task (from matrix)
    const pomTask = e.target.closest('[data-pom-task]');
    if (pomTask) {
      pomLinkTask(pomTask.dataset.pomTask);
      return;
    }
  });

  // ── Pomodoro widget bindings ──
  document.getElementById('pom-start').addEventListener('click', pomStart);
  document.getElementById('pom-reset').addEventListener('click', pomReset);
  document.getElementById('pom-skip').addEventListener('click', pomSkip);
  document.getElementById('pom-minimize').addEventListener('click', () => {
    document.getElementById('pomodoro-widget').classList.toggle('minimized');
  });
  document.getElementById('pom-task-select').addEventListener('change', e => {
    pom.linkedTaskId = e.target.value || null;
    pomUpdateUI();
  });

  // Init pomodoro display
  pomUpdateUI();
}

// ─── Init ─────────────────────────────────────────────────────────
async function init() {
  // Apply theme
  document.documentElement.setAttribute('data-theme', state.theme);
  document.getElementById('theme-toggle').textContent = state.theme === 'dark' ? '🌙' : '☀️';
  if (!localStorage.getItem('theme')) localStorage.setItem('theme', 'light');

  // Bind all events
  bindEvents();

  // Load data
  try {
    await refreshAll();
  } catch (err) {
    console.error('Failed to load initial data:', err);
  }

  // Initial render
  navigate('dashboard');

  // Welcome message in chat
  state.chatHistory = [];
  const msgs = document.getElementById('chat-messages');
  if (msgs && !msgs.children.length) {
    const welcome = appendChatBubble('assistant',
      "Hi! I'm your AI time management coach. I can see your goals and tasks to give you personalized advice.\n\nTry asking me:\n• \"What should I focus on today?\"\n• \"Help me plan my week\"\n• \"I'm feeling overwhelmed, what should I do first?\"");
    state.chatHistory.push({ role: 'assistant', content: welcome.textContent });
  }
}

document.addEventListener('DOMContentLoaded', init);
