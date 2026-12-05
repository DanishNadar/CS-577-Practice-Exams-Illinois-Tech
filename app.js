import { exams } from './exams.js';
import { mergeStates } from './lib/merge.js';

const app = document.getElementById('app');
const letters = 'ABCD';
const stateKey = 'cs577State';
const studyIdKey = 'cs577StudyId';
const legacyHistoryKey = 'cs577History';
const themeKey = 'cs577Theme';
const examDate = new Date(2026, 11, 7);
const secondsPerQuestion = 144;
const syncDelayMs = 1200;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let state = loadState();
let studyId = localStorage.getItem(studyIdKey) || newId();
let syncStatus = 'local';
let screen = 'home';
let current = null;
let viewIndex = 0;
let timer = null;
let deadline = 0;
let lastClockSave = 0;
let syncTimer = null;
let preferredMode = 'learn';

const esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const now = () => Date.now();

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function shuffled(length) {
  const items = [...Array(length).keys()];
  for (let i = length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

// ---------- persistence ----------

function loadState() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(stateKey)); } catch {}
  const loaded = saved?.attempts ? saved : { version: 1, attempts: {} };
  migrateLegacyHistory(loaded);
  return loaded;
}

// turns the old score-only history list into attempt records once
function migrateLegacyHistory(target) {
  let legacy = [];
  try { legacy = JSON.parse(localStorage.getItem(legacyHistoryKey) || '[]'); } catch {}
  for (const entry of legacy) {
    const id = newId();
    const time = Date.parse(entry.date) || now();
    const items = examItems(entry.e);
    target.attempts[id] = {
      id, kind: 'exam', e: entry.e, items, mode: entry.mode,
      order: entry.order || items.map(() => [0, 1, 2, 3]), answers: entry.answers || null,
      checked: items.map(() => false), flags: items.map(() => false), index: 0,
      status: 'done', score: entry.score, maxScore: 100, startedAt: time, finishedAt: time, updatedAt: time,
    };
  }
  if (legacy.length) {
    localStorage.setItem(stateKey, JSON.stringify(target));
    localStorage.removeItem(legacyHistoryKey);
  }
}

function saveLocal() {
  try { localStorage.setItem(stateKey, JSON.stringify(state)); } catch {}
}

function save(attempt) {
  if (attempt) attempt.updatedAt = now();
  saveLocal();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, syncDelayMs);
}

function setSyncStatus(status) {
  syncStatus = status;
  const pill = document.getElementById('syncPill');
  if (pill) {
    pill.className = `pill ${status}`;
    pill.textContent = { synced: 'Synced', syncing: 'Saving…', offline: 'Offline · saved here', local: 'Saved on this device' }[status];
  }
}

async function syncNow(keepalive = false) {
  if (location.protocol === 'file:') return setSyncStatus('local');
  setSyncStatus('syncing');
  try {
    const body = JSON.stringify(state);
    const response = await fetch(`/api/state?id=${studyId}`, {
      method: 'PUT', keepalive: keepalive && body.length < 60000, headers: { 'content-type': 'application/json' }, body,
    });
    if (response.status === 503) return setSyncStatus('local');
    if (!response.ok) throw new Error(`sync failed: ${response.status}`);
    const { data } = await response.json();
    adoptRemote(data);
    setSyncStatus('synced');
  } catch {
    setSyncStatus('offline');
  }
}

// merge what the server returned, keeping any edits made while the request was in flight
function adoptRemote(remote) {
  const before = JSON.stringify(state);
  state = mergeStates(state, remote);
  if (JSON.stringify(state) === before) return;
  saveLocal();
  if (current && state.attempts[current.id] !== current) {
    current = state.attempts[current.id];
    if (screen !== 'question' || current.status !== 'active') render();
  } else if (screen === 'home') {
    render();
  }
}

// ---------- attempt model ----------

function examItems(e) {
  return exams[e].map((_, i) => [e, i]);
}

function question(attempt, n) {
  const [e, i] = attempt.items[n];
  return exams[e][i];
}

function isSingleChoice(attempt, n) {
  return attempt.items[n][1] < 5;
}

function points(attempt, n) {
  const chosen = attempt.answers[n];
  const correct = question(attempt, n).correct;
  if (!chosen.length) return 0;
  if (isSingleChoice(attempt, n)) return chosen.length === 1 && correct.includes(chosen[0]) ? 4 : 0;
  return [0, 1, 2, 3].filter(k => chosen.includes(k) === correct.includes(k)).length;
}

function totalScore(attempt) {
  return attempt.items.reduce((sum, _, n) => sum + points(attempt, n), 0);
}

function attemptsWhere(predicate) {
  return Object.values(state.attempts).filter(predicate);
}

function activeExamAttempt(e) {
  return attemptsWhere(a => a.status === 'active' && a.kind === 'exam' && a.e === e).sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

function attemptTitle(attempt) {
  if (attempt.kind === 'drill') return 'Missed-question drill';
  return attempt.e === 0 ? 'Original practice final' : `Practice exam ${attempt.e + 1}`;
}

function createAttempt(kind, e, items, mode) {
  const time = now();
  const attempt = {
    id: newId(), kind, e, items, mode,
    order: items.map(([x, i]) => shuffled(exams[x][i].opts.length)),
    answers: items.map(() => []), checked: items.map(() => false), flags: items.map(() => false),
    index: 0, remainingMs: mode === 'timed' ? items.length * secondsPerQuestion * 1000 : null,
    status: 'active', startedAt: time, updatedAt: time,
  };
  state.attempts[attempt.id] = attempt;
  save(attempt);
  return attempt;
}

// latest graded outcome per question, so a later correct answer clears an earlier miss
function latestResults() {
  const latest = new Map();
  const graded = attemptsWhere(a => a.status === 'done' && a.answers).sort((a, b) => a.finishedAt - b.finishedAt);
  for (const attempt of graded) {
    attempt.items.forEach(([e, i], n) => latest.set(`${e}:${i}`, { e, i, points: points(attempt, n) }));
  }
  return [...latest.values()];
}

function missedItems() {
  return latestResults().filter(r => r.points < 4).map(r => [r.e, r.i]);
}

function topicMastery() {
  const byTopic = new Map();
  for (const r of latestResults()) {
    const topic = exams[r.e][r.i].topic;
    const entry = byTopic.get(topic) || { topic, earned: 0, seen: 0 };
    entry.earned += r.points;
    entry.seen += 1;
    byTopic.set(topic, entry);
  }
  return [...byTopic.values()].map(t => ({ ...t, pct: Math.round((t.earned / (t.seen * 4)) * 100) })).sort((a, b) => a.pct - b.pct);
}

// ---------- clock ----------

function startClock() {
  stopClock();
  if (current?.status !== 'active' || current.mode !== 'timed') return;
  deadline = now() + current.remainingMs;
  lastClockSave = now();
  timer = setInterval(tick, 250);
  tick();
}

function stopClock() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  current.remainingMs = Math.max(0, deadline - now());
  save(current);
}

function tick() {
  const remaining = Math.max(0, deadline - now());
  current.remainingMs = remaining;
  const seconds = Math.ceil(remaining / 1000);
  const clock = document.getElementById('clock');
  if (clock) clock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  if (now() - lastClockSave > 5000) {
    lastClockSave = now();
    save(current);
  }
  if (!remaining) finishAttempt(true);
}

// ---------- actions ----------

function goHome() {
  stopClock();
  current = null;
  screen = 'home';
  render();
  scrollTo(0, 0);
}

function openAttempt(attempt) {
  stopClock();
  current = attempt;
  viewIndex = attempt.status === 'active' ? attempt.index || 0 : 0;
  screen = attempt.status === 'active' ? 'question' : 'results';
  startClock();
  render();
  scrollTo(0, 0);
}

function startExam(e) {
  const existing = activeExamAttempt(e);
  if (existing && !confirm('You have an attempt in progress on this exam. Discard it and start over?')) return;
  if (existing) {
    existing.status = 'discarded';
    save(existing);
  }
  openAttempt(createAttempt('exam', e, examItems(e), preferredMode));
}

function startDrill() {
  const missed = missedItems();
  if (!missed.length) return;
  const picked = shuffled(missed.length).slice(0, 25).map(n => missed[n]);
  openAttempt(createAttempt('drill', null, picked, 'learn'));
}

function discardAttempt(id) {
  if (!confirm('Discard this in-progress attempt? Your answers in it will be lost.')) return;
  state.attempts[id].status = 'discarded';
  save(state.attempts[id]);
  render();
}

function jump(n) {
  if (n < 0 || n >= current.items.length) return;
  viewIndex = n;
  if (current.status === 'active') {
    current.index = n;
    save(current);
  }
  screen = 'question';
  render();
}

function choose(k) {
  if (current.status !== 'active' || current.checked[viewIndex]) return;
  const chosen = current.answers[viewIndex];
  current.answers[viewIndex] = isSingleChoice(current, viewIndex) ? [k] : chosen.includes(k) ? chosen.filter(v => v !== k) : [...chosen, k];
  save(current);
  render();
}

function checkAnswer() {
  if (current.mode !== 'learn' || !current.answers[viewIndex].length) return;
  current.checked[viewIndex] = true;
  save(current);
  render();
}

function toggleFlag() {
  current.flags[viewIndex] = !current.flags[viewIndex];
  save(current);
  render();
}

function finishAttempt(auto) {
  if (current.status !== 'active') {
    screen = 'results';
    return render();
  }
  const blank = current.answers.filter(a => !a.length).length;
  const warning = blank ? `Submit this attempt? ${blank} unanswered question${blank === 1 ? '' : 's'} will receive zero.` : 'Submit this attempt?';
  if (!auto && !confirm(warning)) return;
  stopClock();
  current.status = 'done';
  current.score = totalScore(current);
  current.maxScore = current.items.length * 4;
  current.finishedAt = now();
  save(current);
  screen = 'results';
  render();
  scrollTo(0, 0);
}

async function copyKey() {
  try {
    await navigator.clipboard.writeText(studyId);
    toast('Study key copied');
  } catch {
    toast('Select the key and copy it manually');
  }
}

function useKey() {
  const input = document.getElementById('keyInput');
  const key = input.value.trim().toLowerCase();
  if (!idPattern.test(key)) return toast('That does not look like a study key');
  studyId = key;
  localStorage.setItem(studyIdKey, studyId);
  toast('Linked. Merging progress from that key…');
  syncNow().then(render);
}

function setTheme(name) {
  document.documentElement.dataset.theme = name;
  localStorage.setItem(themeKey, name);
  markTheme();
}

function markTheme() {
  const active = document.documentElement.dataset.theme || 'dual';
  document.querySelectorAll('.themes button').forEach(b => b.classList.toggle('on', b.dataset.arg === active));
}

function toast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 2600);
}

const actions = {
  home: goHome,
  start: arg => startExam(Number(arg)),
  drill: startDrill,
  open: id => openAttempt(state.attempts[id]),
  discard: discardAttempt,
  jump: arg => jump(Number(arg)),
  choose: arg => choose(Number(arg)),
  check: checkAnswer,
  flag: toggleFlag,
  finish: () => finishAttempt(false),
  results: () => finishAttempt(false),
  copyKey,
  useKey,
  theme: setTheme,
};

// ---------- views ----------

function render() {
  if (screen === 'question' && current) return renderQuestion();
  if (screen === 'results' && current) return renderResults();
  renderHome();
}

function daysLeft() {
  return Math.ceil((examDate - now()) / 864e5);
}

function formatTime(ms) {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderHome() {
  const days = daysLeft();
  const done = attemptsWhere(a => a.status === 'done').sort((a, b) => b.finishedAt - a.finishedAt);
  const active = attemptsWhere(a => a.status === 'active').sort((a, b) => b.updatedAt - a.updatedAt);
  const missed = missedItems().length;
  const weakest = topicMastery().slice(0, 6);

  const resumePanel = active.length ? `
    <div class="panel resume"><div class="tag">Pick up where you left off</div>
      ${active.map(a => {
        const answered = a.answers.filter(x => x.length).length;
        return `<div class="hrow"><span><b>${attemptTitle(a)}</b><small>${a.mode === 'timed' ? `Exam mode · ${formatTime(a.remainingMs)} left` : 'Study mode'} · ${answered}/${a.items.length} answered · Q${(a.index || 0) + 1}</small></span>
          <div class="btns"><button class="primary" data-action="open" data-arg="${a.id}">Resume</button><button data-action="discard" data-arg="${a.id}">Discard</button></div></div>`;
      }).join('')}
    </div>` : '';

  const studyPanel = `
    <div class="panel focus"><div class="row"><div><div class="tag">Smart review</div><h3>Weakest topics</h3></div>
      <button class="primary" data-action="drill" ${missed ? '' : 'disabled'}>Drill ${missed} missed question${missed === 1 ? '' : 's'}</button></div>
      ${weakest.length ? weakest.map(t => `<div class="mastery"><span>${esc(t.topic)}</span><div class="meter"><i style="width:${Math.max(t.pct, 3)}%"></i></div><b>${t.pct}%</b></div>`).join('')
        : '<p class="muted">Finish an attempt and your weakest topics will appear here. Missed questions feed the drill until you answer them correctly.</p>'}
    </div>`;

  const cards = exams.map((_, e) => {
    const finished = done.filter(a => a.kind === 'exam' && a.e === e);
    const inProgress = activeExamAttempt(e);
    const best = finished.length ? Math.max(...finished.map(a => a.score)) : null;
    return `<div class="card"><span class="num">${String(e + 1).padStart(2, '0')}</span>
      <div class="tag">${e === 0 ? 'Official practice' : `Generated variant ${e}`}</div>
      <h2>${e === 0 ? 'Original practice final' : `Practice exam ${e + 1}`}</h2>
      <p class="muted">${e === 0 ? 'Original questions and official answer key.' : 'Same topic order, new scenarios and reordered choices.'}</p>
      <small>25 questions · ${finished.length} attempt${finished.length === 1 ? '' : 's'}${best !== null ? ` · Best ${best}/100` : ''}</small>
      ${inProgress
        ? `<div class="btns"><button class="primary" data-action="open" data-arg="${inProgress.id}">Resume · ${inProgress.answers.filter(x => x.length).length}/25</button><button data-action="start" data-arg="${e}">Restart</button></div>`
        : `<button class="primary" data-action="start" data-arg="${e}">Start attempt</button>`}
    </div>`;
  }).join('');

  const history = done.length ? `<div class="panel hist">${done.map(a => `
    <div class="hrow"><span><b>${attemptTitle(a)}</b><small>${a.mode === 'learn' ? 'Study' : 'Timed'} · ${new Date(a.finishedAt).toLocaleString()}</small></span>
      <b class="glow">${a.score}/${a.maxScore || 100}</b>
      ${a.answers ? `<button class="review" data-action="open" data-arg="${a.id}">Review answers</button>` : '<small class="muted">Score only</small>'}
    </div>`).join('')}</div>` : '<p class="muted">Completed attempts will appear here.</p>';

  const syncPanel = `
    <div class="panel sync"><div class="tag">Sync across devices</div>
      <p class="muted"><small>Your progress saves on this device instantly and syncs to the cloud database under this study key. Paste the key on another device to share history. Anyone with the key can see and change that history, so keep it to yourself.</small></p>
      <div class="keyrow"><code>${studyId}</code><button data-action="copyKey">Copy key</button></div>
      <div class="keyrow"><input id="keyInput" type="text" placeholder="Paste a study key from another device" spellcheck="false" autocomplete="off"><button data-action="useKey">Use key</button></div>
    </div>`;

  app.innerHTML = `
    <section class="hero"><div class="tag">Final exam · December 7, 2026</div><h1>Practice until it clicks.</h1>
      <p class="lead">Six full-length forms built to mirror the real final. Drill in study mode, then prove it against the clock.</p>
      <div class="chips"><span><b>6</b> exams</span><span><b>150</b> questions</span><span><b>${done.length}</b> completed</span>
        <span class="hot">${days > 0 ? `<b>${days}</b> day${days === 1 ? '' : 's'} to go` : '<b>Exam</b> day'}</span></div>
    </section>
    ${resumePanel}
    <div class="panel"><h3>Choose how to practice</h3><div class="modes">
      <label class="mode"><input type="radio" name="mode" value="learn" ${preferredMode === 'learn' ? 'checked' : ''}><span><b>Study mode</b><small>Check each answer and see explanations as you go</small></span></label>
      <label class="mode"><input type="radio" name="mode" value="timed" ${preferredMode === 'timed' ? 'checked' : ''}><span><b>Exam mode</b><small>60 minutes on the clock (pauses when you leave), explanations after you submit</small></span></label>
    </div><small>Original scoring: Q1–5 single choice, 4 or 0 points. Q6–25 multiple choice, 1 point per correct decision; blank answers receive zero. Answer order is shuffled every attempt.</small></div>
    <div class="cards">${cards}</div>
    ${studyPanel}
    <h3>Attempt history</h3>${history}
    ${syncPanel}`;
}

function renderQuestion() {
  const attempt = current;
  const n = viewIndex;
  const q = question(attempt, n);
  const reveal = attempt.checked[n] || attempt.status !== 'active';
  const single = isSingleChoice(attempt, n);
  const total = attempt.items.length;
  const answered = attempt.answers.filter(a => a.length).length;
  const isLast = n === total - 1;
  const heading = attempt.status !== 'active' ? 'Review your answers' : attempt.mode === 'learn' ? 'Study mode' : 'Timed exam';

  const nav = attempt.items.map((_, i) => {
    const status = attempt.status !== 'active' ? (points(attempt, i) === 4 ? 'checked' : 'missed') : attempt.checked[i] ? 'checked' : attempt.answers[i].length ? 'done' : '';
    return `<button class="${status} ${i === n ? 'current' : ''} ${attempt.flags[i] ? 'flagged' : ''}" data-action="jump" data-arg="${i}">${i + 1}</button>`;
  }).join('');

  const options = attempt.order[n].map((k, p) => {
    const isCorrect = q.correct.includes(k);
    const picked = attempt.answers[n].includes(k);
    const verdict = reveal ? (isCorrect ? 'right' : picked ? 'wrong' : '') : '';
    const why = reveal ? `<div class="why"><b>${isCorrect ? 'Correct statement' : 'Incorrect statement'}</b> · ${esc(q.why[k])}<br>${picked === isCorrect ? 'Your decision was correct.' : 'Your decision was incorrect.'}</div>` : '';
    return `<label class="option ${verdict}"><input type="${single ? 'radio' : 'checkbox'}" name="answer" ${picked ? 'checked' : ''} ${reveal ? 'disabled' : ''} data-action="choose" data-arg="${k}">
      <div><b>${letters[p]}.</b> ${esc(q.opts[k])}${why}</div></label>`;
  }).join('');

  const correctLetters = attempt.order[n].map((k, p) => (q.correct.includes(k) ? letters[p] : '')).filter(Boolean).join(', ');
  const feedback = reveal ? `<div class="feedback"><b>${points(attempt, n)}/4 points · ${esc(q.topic)}</b><br>Correct answer${q.correct.length > 1 ? 's' : ''}: ${correctLetters}</div>` : '';
  const source = attempt.kind === 'drill' ? `<small>From ${attempt.items[n][0] === 0 ? 'original final' : `practice exam ${attempt.items[n][0] + 1}`}, Q${attempt.items[n][1] + 1}</small>` : '';
  const canCheck = attempt.mode === 'learn' && !reveal;

  app.innerHTML = `
    <div class="row"><div><div class="tag">${attemptTitle(attempt)}</div><h2>${heading}</h2></div><b id="clock">${attempt.status === 'active' && attempt.mode === 'timed' ? formatTime(attempt.remainingMs) : ''}</b></div>
    <div class="layout">
      <aside class="panel"><small>${answered}/${total} answered</small><div class="bar"><div style="width:${(answered / total) * 100}%"></div></div>
        <div class="nav">${nav}</div>
        <p class="muted"><small>Q1–5 of each form: select one · Q6–25: select all<br>Keys: 1–4 or A–D choose · Enter check · ← → move · F flag</small></p>
        <button data-action="${attempt.status === 'active' ? 'finish' : 'results'}">${attempt.status === 'active' ? 'Submit attempt' : 'Results'}</button>
      </aside>
      <section class="panel">
        <div class="row"><span class="tag">Question ${n + 1} of ${total}</span><small>4 points · ${single ? 'Select ONE' : 'Select ALL that apply'}</small></div>
        ${source}<h3>${esc(q.q)}</h3>${options}${feedback}
        <div class="actions">
          <button data-action="jump" data-arg="${n - 1}" ${n === 0 ? 'disabled' : ''}>Previous</button>
          <button class="flagbtn ${attempt.flags[n] ? 'on' : ''}" data-action="flag">${attempt.flags[n] ? '⚑ Flagged' : '⚐ Flag'}</button>
          ${canCheck ? `<button class="primary" data-action="check" ${attempt.answers[n].length ? '' : 'disabled'}>Check answer</button>` : ''}
          <button data-action="${isLast ? (attempt.status === 'active' ? 'finish' : 'results') : 'jump'}" data-arg="${n + 1}">${isLast ? (attempt.status === 'active' ? 'Submit attempt' : 'Results') : 'Next question'}</button>
        </div>
      </section>
    </div>`;
}

function renderResults() {
  const attempt = current;
  const score = totalScore(attempt);
  const max = attempt.items.length * 4;
  const pct = Math.round((score / max) * 100);
  const split = attempt.kind === 'exam'
    ? `<p>Fundamentals: ${attempt.items.slice(0, 5).reduce((s, _, n) => s + points(attempt, n), 0)}/20 · Post-midterm: ${attempt.items.slice(5).reduce((s, _, n) => s + points(attempt, n + 5), 0)}/80</p>`
    : `<p>${attempt.items.filter((_, n) => points(attempt, n) === 4).length} of ${attempt.items.length} questions fully correct. Fully correct ones leave the missed list.</p>`;
  const flagged = attempt.flags.filter(Boolean).length;

  app.innerHTML = `
    <div class="panel result"><div class="ring" style="--p:${pct}"><div><div class="score">${score}</div><small>out of ${max}</small></div></div>
      <div><div class="tag">${attemptTitle(attempt)} · ${attempt.status === 'active' ? 'In progress' : 'Complete'}</div><h1>Attempt results</h1>${split}
        <div class="actions"><button class="primary" data-action="jump" data-arg="0">Review all questions</button><button data-action="home">Back to exam library</button></div></div>
    </div>
    <h2>Question breakdown${flagged ? ` <small class="muted">· ${flagged} flagged</small>` : ''}</h2>
    <div class="panel">${attempt.items.map((_, n) => {
      const got = points(attempt, n);
      return `<div class="row trow"><span>${attempt.flags[n] ? '⚑ ' : ''}Q${n + 1} · ${esc(question(attempt, n).topic)}</span><button class="${got === 4 ? '' : 'miss'}" data-action="jump" data-arg="${n}">${got}/4 · Review</button></div>`;
    }).join('')}</div>`;
}

// ---------- wiring ----------

document.addEventListener('click', event => {
  const el = event.target.closest('[data-action]');
  if (el && !el.disabled) actions[el.dataset.action]?.(el.dataset.arg);
});

document.addEventListener('keydown', event => {
  if (screen !== 'question' || !current || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.matches('input[type=text], textarea')) return;
  const key = event.key.toLowerCase();
  const position = '1234'.includes(key) ? '1234'.indexOf(key) : 'abcd'.indexOf(key);
  if (key.length === 1 && position >= 0 && position < current.order[viewIndex].length) choose(current.order[viewIndex][position]);
  else if (event.key === 'ArrowRight') jump(viewIndex + 1);
  else if (event.key === 'ArrowLeft') jump(viewIndex - 1);
  else if (key === 'f') toggleFlag();
  else if (event.key === 'Enter' && event.target.tagName !== 'BUTTON') checkAnswer();
});

document.addEventListener('change', event => {
  if (event.target.name === 'mode') preferredMode = event.target.value;
});

// cursor-following glow for glass surfaces
document.addEventListener('pointermove', event => {
  for (let el = event.target; el && el.matches; el = el.parentElement) {
    if (el.matches('.card,.panel,button')) {
      const rect = el.getBoundingClientRect();
      el.style.setProperty('--x', `${event.clientX - rect.left}px`);
      el.style.setProperty('--y', `${event.clientY - rect.top}px`);
    }
  }
});

// flush the clock and pending saves when the tab is hidden or closed
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  if (timer) current.remainingMs = Math.max(0, deadline - now());
  saveLocal();
  clearTimeout(syncTimer);
  syncNow(true);
});

// pause the exam clock when the page is closed or navigated away, and resume it if the page comes back from cache
window.addEventListener('pagehide', () => stopClock());
window.addEventListener('pageshow', event => { if (event.persisted && screen === 'question') startClock(); });

localStorage.setItem(studyIdKey, studyId);
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js');
setSyncStatus('local');
markTheme();
render();
syncNow();
