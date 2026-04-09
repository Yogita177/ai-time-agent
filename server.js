require('dotenv').config({ override: true });
const express = require('express');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Anthropic = require('@anthropic-ai/sdk');
const { createClient } = require('@supabase/supabase-js');

// Prevent server crashes from aborted streams or unhandled rejections
process.on('uncaughtException', (err) => {
  if (err.name === 'APIUserAbortError' || err.message?.includes('aborted')) return;
  console.error('[uncaughtException]', err.message);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  if (msg.includes('aborted') || reason?.name === 'APIUserAbortError') return;
  console.error('[unhandledRejection]', msg);
});

const app = express();
const PORT = process.env.PORT || 3000;
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Data Layer (Supabase + in-memory cache) ──────────────────────────────────

const DEFAULT_DATA = {
  goals: { shortTerm: [], longTerm: [] },
  tasks: [],
  streaks: { currentStreak: 0, longestStreak: 0, lastActiveDate: null },
  dailyPlans: []
};

let memoryData = null;  // in-memory cache — always up to date
let supabase = null;
let useLocalFallback = false;

// Local file fallback (for running without Supabase)
const DATA_FILE = path.join(__dirname, 'data', 'data.json');

function initSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  const valid = url && key && url.startsWith('https://') && !url.includes('your-supabase');
  if (valid) {
    supabase = createClient(url, key);
    console.log('  Database: Supabase ✓');
  } else {
    useLocalFallback = true;
    console.log('  Database: local file (set SUPABASE_URL + SUPABASE_SERVICE_KEY for cloud storage)');
  }
}

async function loadData() {
  if (useLocalFallback) {
    if (!fs.existsSync(DATA_FILE)) {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(DEFAULT_DATA, null, 2));
    }
    memoryData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    return;
  }
  const { data: row, error } = await supabase
    .from('app_data').select('data').eq('id', 'main').maybeSingle();
  if (error) { console.error('Supabase load error:', error.message); memoryData = { ...DEFAULT_DATA }; return; }
  if (!row) {
    memoryData = { ...DEFAULT_DATA };
    await supabase.from('app_data').insert({ id: 'main', data: memoryData });
  } else {
    memoryData = row.data;
  }
}

// Synchronous read from memory cache
function readData() {
  return memoryData || { ...DEFAULT_DATA };
}

// Sync write to memory, async persist to Supabase/file
function writeData(data) {
  memoryData = data;
  if (useLocalFallback) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } else {
    supabase.from('app_data')
      .upsert({ id: 'main', data })
      .then(({ error }) => { if (error) console.error('Supabase write error:', error.message); })
      .catch(err => console.error('Supabase write error:', err.message));
  }
}

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Context Builder ──────────────────────────────────────────────────────────

function buildContext(data) {
  const now = new Date();
  const today = now.toISOString().split('T')[0];
  const pendingTasks = data.tasks.filter(t => !t.completed);
  const completedToday = data.tasks.filter(
    t => t.completed && t.completedAt && t.completedAt.startsWith(today)
  );
  return {
    currentDateTime: now.toISOString(),
    dayOfWeek: now.toLocaleDateString('en-US', { weekday: 'long' }),
    shortTermGoals: data.goals.shortTerm,
    longTermGoals: data.goals.longTerm,
    pendingTasks: pendingTasks.sort((a, b) => b.priority - a.priority),
    completedTodayCount: completedToday.length,
    streaks: data.streaks,
    totalPendingCount: pendingTasks.length
  };
}

// ─── Strip markdown fences from AI JSON responses ─────────────────────────────

function stripFences(text) {
  return text.replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '').trim();
}

// ─── System Prompt ────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are an expert AI time management coach and productivity agent. Your role is to help users achieve their goals through strategic task planning, prioritization, and daily schedule optimization.

Your core principles:
- Always align tasks and suggestions with the user's stated goals
- Apply time-boxing and time-blocking techniques from productivity research
- Consider energy levels throughout the day (deep work in morning, admin in afternoon)
- Be specific and actionable — vague advice is useless
- Respect the user's existing commitments and workload

When suggesting tasks, always respond with valid JSON in this EXACT format (no markdown, no extra text):
{
  "suggestions": [
    {
      "text": "Specific, actionable task description",
      "priority": 4,
      "estimatedMinutes": 45,
      "tags": ["deep-work"],
      "rationale": "Why this task matters right now"
    }
  ],
  "insight": "A brief strategic observation about the user's current situation"
}

When generating a daily plan, respond with valid JSON in this EXACT format:
{
  "plan": [
    {
      "startTime": "09:00",
      "endTime": "10:30",
      "activity": "Task or activity name",
      "type": "deep-work",
      "taskId": null,
      "notes": "Optional context or tips"
    }
  ],
  "summary": "Brief overview of the day's strategy",
  "advice": "One key tip for making today successful"
}

Type values for daily plan: "deep-work", "shallow-work", "break", "admin", "personal", "exercise", "meal"

When prioritizing tasks, respond with valid JSON in this EXACT format:
{
  "prioritized": [
    { "taskId": "existing-task-id", "newPriority": 5, "reason": "Why this rank" }
  ],
  "dropped": [],
  "insight": "Strategic observation"
}

For general chat, respond naturally as a warm, direct, evidence-based productivity coach. No JSON needed.

Current context will be provided in each message. Use it to give personalized, relevant advice.`;

// ─── Goals API ────────────────────────────────────────────────────────────────

app.get('/api/goals', (req, res) => {
  const data = readData();
  res.json(data.goals);
});

app.post('/api/goals', (req, res) => {
  const { type, text, deadline } = req.body;
  if (!['shortTerm', 'longTerm'].includes(type) || !text?.trim()) {
    return res.status(400).json({ error: 'type (shortTerm/longTerm) and text are required' });
  }
  const data = readData();
  const goal = {
    id: randomUUID(),
    text: text.trim(),
    deadline: deadline || null,
    createdAt: new Date().toISOString()
  };
  data.goals[type].push(goal);
  writeData(data);
  res.status(201).json(goal);
});

app.delete('/api/goals/:type/:id', (req, res) => {
  const { type, id } = req.params;
  if (!['shortTerm', 'longTerm'].includes(type)) {
    return res.status(400).json({ error: 'Invalid type' });
  }
  const data = readData();
  const before = data.goals[type].length;
  data.goals[type] = data.goals[type].filter(g => g.id !== id);
  if (data.goals[type].length === before) return res.status(404).json({ error: 'Goal not found' });
  writeData(data);
  res.json({ deleted: id });
});

// ─── Tasks API ────────────────────────────────────────────────────────────────

app.get('/api/tasks', (req, res) => {
  const data = readData();
  let tasks = [...data.tasks];
  if (req.query.goalId) tasks = tasks.filter(t => t.goalId === req.query.goalId);
  if (req.query.completed !== undefined) {
    const want = req.query.completed === 'true';
    tasks = tasks.filter(t => t.completed === want);
  }
  if (req.query.tag) tasks = tasks.filter(t => t.tags.includes(req.query.tag));
  tasks.sort((a, b) => b.priority - a.priority);
  res.json(tasks);
});

app.post('/api/tasks', (req, res) => {
  const { text, priority = 3, dueDate, tags = [], goalId, estimatedMinutes, urgent = false, important = false } = req.body;
  if (!text?.trim()) return res.status(400).json({ error: 'text is required' });
  const data = readData();
  const task = {
    id: randomUUID(),
    text: text.trim(),
    priority: Math.min(5, Math.max(1, Number(priority))),
    completed: false,
    completedAt: null,
    createdAt: new Date().toISOString(),
    dueDate: dueDate || null,
    tags: Array.isArray(tags) ? tags : [],
    goalId: goalId || null,
    estimatedMinutes: estimatedMinutes ? Number(estimatedMinutes) : null,
    urgent: Boolean(urgent),
    important: Boolean(important),
    pomodoroCount: 0
  };
  data.tasks.push(task);
  writeData(data);
  res.status(201).json(task);
});

app.patch('/api/tasks/:id', (req, res) => {
  const data = readData();
  const idx = data.tasks.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Task not found' });

  const task = data.tasks[idx];
  const updates = { ...req.body };

  // Streak logic on task completion
  if (updates.completed === true && !task.completed) {
    updates.completedAt = new Date().toISOString();
    const today = updates.completedAt.split('T')[0];
    const last = data.streaks.lastActiveDate;
    if (!last) {
      data.streaks.currentStreak = 1;
    } else {
      const diff = (new Date(today) - new Date(last)) / 86400000;
      if (diff === 1) data.streaks.currentStreak += 1;
      else if (diff > 1) data.streaks.currentStreak = 1;
      // diff === 0: same day, no change
    }
    data.streaks.longestStreak = Math.max(data.streaks.longestStreak, data.streaks.currentStreak);
    data.streaks.lastActiveDate = today;
  } else if (updates.completed === false) {
    updates.completedAt = null;
  }

  if (updates.priority !== undefined) {
    updates.priority = Math.min(5, Math.max(1, Number(updates.priority)));
  }

  data.tasks[idx] = { ...task, ...updates };
  writeData(data);
  res.json(data.tasks[idx]);
});

app.delete('/api/tasks/:id', (req, res) => {
  const data = readData();
  const before = data.tasks.length;
  data.tasks = data.tasks.filter(t => t.id !== req.params.id);
  if (data.tasks.length === before) return res.status(404).json({ error: 'Task not found' });
  writeData(data);
  res.json({ deleted: req.params.id });
});

// ─── Stats API ────────────────────────────────────────────────────────────────

app.get('/api/stats', (req, res) => {
  const data = readData();
  const today = new Date().toISOString().split('T')[0];
  const allTasks = data.tasks;
  const completed = allTasks.filter(t => t.completed);
  const pending = allTasks.filter(t => !t.completed);
  const todayCompleted = completed.filter(t => t.completedAt?.startsWith(today));
  const todayPlan = data.dailyPlans.find(p => p.date === today) || null;

  const goalProgress = {};
  for (const type of ['shortTerm', 'longTerm']) {
    for (const goal of data.goals[type]) {
      const linked = allTasks.filter(t => t.goalId === goal.id);
      const done = linked.filter(t => t.completed);
      goalProgress[goal.id] = {
        total: linked.length,
        completed: done.length,
        pct: linked.length ? Math.round((done.length / linked.length) * 100) : 0
      };
    }
  }

  res.json({
    totalTasks: allTasks.length,
    completedTasks: completed.length,
    pendingTasks: pending.length,
    completedToday: todayCompleted.length,
    streaks: data.streaks,
    goalProgress,
    hasTodayPlan: !!todayPlan,
    topPriorityTasks: pending.sort((a, b) => b.priority - a.priority).slice(0, 5)
  });
});

// ─── AI: Suggest Tasks ────────────────────────────────────────────────────────

app.post('/api/ai/suggest', async (req, res) => {
  const data = readData();
  const context = buildContext(data);
  const { focusArea } = req.body;

  const userMessage = `Based on my current goals and tasks, suggest 3-5 new specific tasks I should add.
${focusArea ? `Focus on: ${focusArea}` : ''}

My context:
${JSON.stringify(context, null, 2)}

Respond ONLY with the JSON format specified. No markdown, no extra text.`;

  const message = await client.messages.create({
    model: process.env.AI_MODEL || 'claude-sonnet-4-6',
    max_tokens: 1500,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userMessage }]
  });

  const raw = message.content[0].text;
  try {
    const parsed = JSON.parse(stripFences(raw));
    res.json(parsed);
  } catch {
    res.status(500).json({ error: 'AI returned malformed JSON', raw });
  }
});

// ─── AI: Prioritize Tasks ─────────────────────────────────────────────────────

app.post('/api/ai/prioritize', async (req, res) => {
  const data = readData();
  const context = buildContext(data);

  if (context.pendingTasks.length === 0) {
    return res.json({ prioritized: [], dropped: [], insight: 'No pending tasks to prioritize.' });
  }

  const userMessage = `Review my pending tasks and re-prioritize them based on my goals. Mark tasks misaligned with goals as lower priority.

Context:
${JSON.stringify(context, null, 2)}

Respond ONLY with the JSON prioritization format. Use exact taskId values from the context.`;

  const message = await client.messages.create({
    model: process.env.AI_MODEL || 'claude-sonnet-4-6',
    max_tokens: 2000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userMessage }]
  });

  const raw = message.content[0].text;
  let parsed;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return res.status(500).json({ error: 'AI returned malformed JSON', raw });
  }

  // Apply priority updates
  if (parsed.prioritized) {
    for (const update of parsed.prioritized) {
      const task = data.tasks.find(t => t.id === update.taskId);
      if (task) task.priority = Math.min(5, Math.max(1, Number(update.newPriority)));
    }
    writeData(data);
  }

  res.json(parsed);
});

// ─── AI: Daily Plan ───────────────────────────────────────────────────────────

app.post('/api/ai/daily-plan', async (req, res) => {
  const data = readData();
  const context = buildContext(data);
  const { wakeTime = '08:00', sleepTime = '23:00', focusHours } = req.body;

  const userMessage = `Create a time-blocked daily schedule for today (${context.currentDateTime}, ${context.dayOfWeek}).
Wake time: ${wakeTime}, Sleep time: ${sleepTime}.
${focusHours ? `Best focus hours: ${focusHours}` : ''}

Schedule ALL pending tasks into time blocks. Include breaks, meals, and buffer time.
Context:
${JSON.stringify(context, null, 2)}

Respond ONLY with the JSON daily plan format. No markdown, no extra text.`;

  const message = await client.messages.create({
    model: process.env.AI_MODEL || 'claude-sonnet-4-6',
    max_tokens: 3000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userMessage }]
  });

  const raw = message.content[0].text;
  let parsed;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return res.status(500).json({ error: 'AI returned malformed JSON', raw });
  }

  // Save plan
  const today = new Date().toISOString().split('T')[0];
  const existingIdx = data.dailyPlans.findIndex(p => p.date === today);
  const planRecord = { date: today, plan: parsed, generatedAt: new Date().toISOString() };
  if (existingIdx >= 0) data.dailyPlans[existingIdx] = planRecord;
  else data.dailyPlans.push(planRecord);
  if (data.dailyPlans.length > 30) {
    data.dailyPlans = data.dailyPlans
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, 30);
  }
  writeData(data);

  res.json(parsed);
});

// ─── AI: Chat (streaming) ─────────────────────────────────────────────────────

app.post('/api/ai/chat', async (req, res) => {
  const { messages, includeContext = true } = req.body;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let systemPrompt = SYSTEM_PROMPT;
  if (includeContext) {
    const data = readData();
    const context = buildContext(data);
    systemPrompt += `\n\n=== CURRENT USER CONTEXT ===\n${JSON.stringify(context, null, 2)}`;
  }

  let streamRef = null;
  req.on('close', () => {
    if (streamRef) {
      try { streamRef.abort(); } catch {}
    }
  });

  try {
    const stream = client.messages.stream({
      model: process.env.AI_MODEL || 'claude-sonnet-4-6',
      max_tokens: 2000,
      system: systemPrompt,
      messages: messages.slice(-20) // sliding window to avoid context overflow
    });
    streamRef = stream;

    stream.on('text', (text) => {
      res.write(`data: ${JSON.stringify({ type: 'chunk', text })}\n\n`);
    });

    stream.on('message', () => {
      res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
      res.end();
    });

    stream.on('error', (err) => {
      res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
      res.end();
    });
  } catch (err) {
    res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
    res.end();
  }
});

// ─── Error Handler ────────────────────────────────────────────────────────────

app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  if (err.message?.includes('401') || err.message?.includes('authentication')) {
    return res.status(401).json({ error: 'Invalid Anthropic API key. Check your .env file.' });
  }
  res.status(500).json({ error: err.message || 'Internal server error' });
});

// ─── Start Server ─────────────────────────────────────────────────────────────

app.listen(PORT, '0.0.0.0', async () => {
  // Find local network IP
  const nets = os.networkInterfaces();
  let localIP = null;
  for (const ifaces of Object.values(nets)) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) {
        localIP = iface.address;
        break;
      }
    }
    if (localIP) break;
  }

  console.log('\n🕐 AI Time Management Agent');
  console.log('─────────────────────────────');
  initSupabase();
  await loadData();
  console.log(`  Local:   http://localhost:${PORT}`);
  if (localIP) {
    console.log(`  Network: http://${localIP}:${PORT}  ← open on your phone`);
  }
  console.log('─────────────────────────────\n');
});
