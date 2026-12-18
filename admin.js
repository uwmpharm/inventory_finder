/* admin.js — admin sign-in and spreadsheet upload */
/* Requires @supabase/supabase-js v2 and SheetJS (XLSX) loaded before this script */

const SUPABASE_URL = 'https://iynuqsbgnshlromwkzfl.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml5bnVxc2JnbnNobHJvbXdremZsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU1MDQ5NzcsImV4cCI6MjA5MTA4MDk3N30.SGvfrCXQbgbZk_ptt97R3sYGetFdB6KfRmJvoF1LpGI';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const NUMERIC_TYPES = new Set(['numeric', 'integer', 'bigint', 'smallint', 'double precision', 'real']);
const INTEGER_TYPES = new Set(['integer', 'bigint', 'smallint']);
const SAMPLE_ROWS   = 8;
const MAX_ERRORS    = 10;

const $ = id => document.getElementById(id);

const state = {
  targets:  [],     // [{ table_name, label, key_columns }]
  columns:  null,   // [{ column_name, data_type, is_key }] for the selected target
  parsed:   null,   // result of parseSheet()
  preview:  null,   // dry-run result for the current inputs
  busy:     false,
};

/* ─────────────────────────────────────────────
   VIEWS
───────────────────────────────────────────── */
function showView(id) {
  for (const v of ['signin-view', 'reset-view', 'denied-view', 'upload-view']) {
    $(v).hidden = v !== id;
  }
}

function setStatus(msg) { $('app-status').textContent = msg || ''; }

/* ─────────────────────────────────────────────
   AUTH
───────────────────────────────────────────── */
let recoveryMode = false;

sb.auth.onAuthStateChange((event, session) => {
  // Defer: calling other supabase methods inside this callback can deadlock.
  setTimeout(() => {
    if (event === 'PASSWORD_RECOVERY') {
      recoveryMode = true;
      showView('reset-view');
      $('new-password').focus();
      return;
    }
    if (recoveryMode && session) return; // stay on reset form until password saved
    route(session);
  }, 0);
});

async function route(session) {
  if (!session) {
    $('admin-user').hidden = true;
    setStatus('');
    showView('signin-view');
    return;
  }
  $('admin-user').hidden = false;
  $('admin-user-email').textContent = session.user.email || '';
  setStatus('Checking access…');

  const { data: isAdmin, error } = await sb.rpc('is_admin');
  if (error) { setStatus(`Couldn't check admin access: ${error.message}`); return; }
  setStatus('');

  if (!isAdmin) { showView('denied-view'); return; }
  showView('upload-view');
  await Promise.all([loadTargets(), loadLog()]);
}

$('signin-form').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.currentTarget;
  $('signin-error').textContent = '';
  if (!form.checkValidity()) {
    const firstInvalid = form.querySelector(':invalid');
    firstInvalid.setAttribute('aria-invalid', 'true');
    $('signin-error').textContent = firstInvalid.validationMessage;
    firstInvalid.focus();
    return;
  }
  const btn = $('signin-btn');
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  const { error } = await sb.auth.signInWithPassword({
    email:    $('email').value.trim(),
    password: $('current-password').value,
  });
  btn.disabled = false;
  btn.textContent = 'Sign in';
  if (error) {
    $('signin-error').textContent = error.message;
    $('current-password').focus();
  }
});

for (const id of ['email', 'current-password', 'new-password']) {
  $(id).addEventListener('input', e => e.target.removeAttribute('aria-invalid'));
}

$('toggle-password').addEventListener('click', e => {
  const input = $('current-password');
  const show  = input.type === 'password';
  input.type  = show ? 'text' : 'password';
  e.currentTarget.setAttribute('aria-pressed', String(show));
  e.currentTarget.textContent = show ? 'Hide password' : 'Show password';
});

$('forgot-btn').addEventListener('click', async () => {
  const email = $('email');
  $('signin-error').textContent = '';
  if (!email.value.trim() || !email.checkValidity()) {
    email.setAttribute('aria-invalid', 'true');
    $('signin-error').textContent = 'Enter your email address first, then choose "Forgot password?".';
    email.focus();
    return;
  }
  const redirectTo = location.origin + location.pathname;
  const { error } = await sb.auth.resetPasswordForEmail(email.value.trim(), { redirectTo });
  setStatus(error ? `Couldn't send reset email: ${error.message}`
                  : 'If that address has an account, a password reset link is on its way.');
});

$('reset-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('new-password');
  $('reset-error').textContent = '';
  if (!input.checkValidity()) {
    input.setAttribute('aria-invalid', 'true');
    $('reset-error').textContent = input.validationMessage;
    input.focus();
    return;
  }
  const { error } = await sb.auth.updateUser({ password: input.value });
  if (error) { $('reset-error').textContent = error.message; return; }
  recoveryMode = false;
  history.replaceState(null, '', location.pathname);
  setStatus('Password saved.');
  const { data } = await sb.auth.getSession();
  route(data.session);
});

$('signout-btn').addEventListener('click', async () => {
  await sb.auth.signOut();
  resetUpload(true);
});

/* ─────────────────────────────────────────────
   TARGETS & COLUMNS
───────────────────────────────────────────── */
async function loadTargets() {
  const { data, error } = await sb.from('upload_targets').select('table_name, label, key_columns').order('label');
  if (error) { $('upload-error').textContent = `Couldn't load tables: ${error.message}`; return; }
  state.targets = data || [];
  const sel = $('target');
  sel.replaceChildren(...state.targets.map(t => new Option(t.label, t.table_name)));
  await onTargetChange();
}

function currentTarget() {
  return state.targets.find(t => t.table_name === $('target').value) || null;
}

async function onTargetChange() {
  invalidatePreview();
  state.columns = null;
  const t = currentTarget();
  if (!t) { $('target-hint').textContent = ''; return; }
  $('target-hint').textContent = `Rows match when ${t.key_columns.map(prettyName).join(' + ')} are the same.`;
  const { data, error } = await sb.rpc('admin_table_columns', { p_table: t.table_name });
  if (error) { $('upload-error').textContent = `Couldn't load columns: ${error.message}`; return; }
  state.columns = data;
  if ($('file').files[0]) await readSelectedFile();
}

$('target').addEventListener('change', onTargetChange);
$('file').addEventListener('change', readSelectedFile);

/* ─────────────────────────────────────────────
   DRAG AND DROP
   Dropped files are put into the native file input, so the rest of the
   flow (and keyboard users choosing a file normally) works the same way.
───────────────────────────────────────────── */
const ACCEPTED_EXT = /\.(xls|xlsx|csv)$/i;
const dropZone = $('drop-zone');
let dragDepth = 0;

const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');

dropZone.addEventListener('dragenter', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  dropZone.classList.add('is-dragover');
});
dropZone.addEventListener('dragover', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
dropZone.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; dropZone.classList.remove('is-dragover'); }
});
dropZone.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove('is-dragover');

  const files = [...e.dataTransfer.files];
  const input = $('file');
  $('upload-error').textContent = '';
  if (files.length !== 1) {
    $('upload-error').textContent = 'Drop one file at a time.';
    return;
  }
  if (!ACCEPTED_EXT.test(files[0].name)) {
    input.setAttribute('aria-invalid', 'true');
    $('upload-error').textContent = `"${files[0].name}" isn't a spreadsheet. Use an .xls, .xlsx or .csv file.`;
    return;
  }
  const dt = new DataTransfer();
  dt.items.add(files[0]);
  input.files = dt.files;
  input.removeAttribute('aria-invalid');
  input.dispatchEvent(new Event('change', { bubbles: true }));
});

// A file dropped just outside the zone would otherwise open in the browser tab
// and leave the admin page.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, e => {
    if (hasFiles(e) && !dropZone.contains(e.target)) e.preventDefault();
  });
}
$('facility').addEventListener('change', invalidatePreview);

/* ─────────────────────────────────────────────
   SPREADSHEET PARSING
───────────────────────────────────────────── */
function normalizeHeader(h) {
  return String(h ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function prettyName(col) {
  return col.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

async function readSelectedFile() {
  invalidatePreview();
  state.parsed = null;
  $('upload-error').textContent = '';
  const file = $('file').files[0];
  if (!file || !state.columns) return;
  try {
    const wb = XLSX.read(await file.arrayBuffer());
    state.parsed = parseSheet(wb, state.columns, currentTarget().key_columns);
    state.parsed.fileName = file.name;
    $('facility-field').hidden = !state.parsed.needsFacility;
    $('facility').required = state.parsed.needsFacility;
  } catch (err) {
    $('file').setAttribute('aria-invalid', 'true');
    $('upload-error').textContent = err.message;
  }
}

/**
 * Reads the first sheet. Finds the header row (the row among the first 20 that
 * names the most table columns), maps headers to columns, and converts cells:
 * numbers for numeric columns, displayed text for text columns, blank → null.
 */
function parseSheet(wb, columns, keyColumns) {
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new Error('The file has no sheets.');
  const opts = { header: 1, defval: null, blankrows: true };
  const raw  = XLSX.utils.sheet_to_json(ws, { ...opts, raw: true });
  const text = XLSX.utils.sheet_to_json(ws, { ...opts, raw: false });

  const colByName = new Map(columns.map(c => [c.column_name, c]));

  let headerIdx = -1, best = 0;
  for (let i = 0; i < Math.min(raw.length, 20); i++) {
    const hits = (raw[i] || []).filter(h => colByName.has(normalizeHeader(h))).length;
    if (hits > best) { best = hits; headerIdx = i; }
  }
  if (headerIdx < 0) {
    throw new Error(`Couldn't find a header row naming any ${keyColumns.map(prettyName).join(' or ')} column.`);
  }

  const headers = raw[headerIdx];
  const mapping = [];          // [{ index, header, column }]
  const ignored = [];
  const used    = new Set();
  headers.forEach((h, index) => {
    if (h == null || String(h).trim() === '') return;
    const col = normalizeHeader(h);
    if (colByName.has(col) && !used.has(col)) {
      used.add(col);
      mapping.push({ index, header: String(h).trim(), column: col });
    } else {
      ignored.push(String(h).trim());
    }
  });

  const missingKeys   = keyColumns.filter(k => !used.has(k));
  const needsFacility = missingKeys.length === 1 && missingKeys[0] === 'pharmacy';
  if (missingKeys.length && !needsFacility) {
    throw new Error(`The file is missing required column(s): ${missingKeys.map(prettyName).join(', ')}.`);
  }

  const rows   = [];
  const errors = [];
  for (let r = headerIdx + 1; r < raw.length; r++) {
    const rawRow  = raw[r]  || [];
    const textRow = text[r] || [];
    if (rawRow.every(v => v == null || String(v).trim() === '')) continue;

    const obj = {};
    for (const { index, column } of mapping) {
      const type = colByName.get(column).data_type;
      const v = convertCell(rawRow[index], textRow[index], type);
      if (v === INVALID) {
        if (errors.length < MAX_ERRORS) {
          errors.push(`Row ${r + 1}, ${prettyName(column)}: "${textRow[index]}" isn't a ${INTEGER_TYPES.has(type) ? 'whole number' : 'number'}.`);
        }
        obj[column] = null;
        obj.__invalid = true;
      } else {
        obj[column] = v;
      }
    }
    rows.push(obj);
  }

  return { rows, mapping, ignored, errors, needsFacility, headerRow: headerIdx + 1,
           invalidCount: rows.filter(r => r.__invalid).length };
}

const INVALID = Symbol('invalid');

// Some exports write text cells as Excel formulas (="11784") to keep leading
// zeros. In a CSV that arrives as literal text, so strip the wrapper.
const EXCEL_TEXT = /^\s*="(.*)"\s*$/s;
const unwrapExcelText = v => (typeof v === 'string' ? v.replace(EXCEL_TEXT, '$1') : v);

function convertCell(rawVal, textVal, type) {
  rawVal  = unwrapExcelText(rawVal);
  textVal = unwrapExcelText(textVal);
  if (rawVal == null || String(rawVal).trim() === '') return null;
  if (NUMERIC_TYPES.has(type)) {
    const n = typeof rawVal === 'number' ? rawVal : Number(String(rawVal).replace(/[,\s]/g, ''));
    if (!Number.isFinite(n)) return INVALID;
    if (INTEGER_TYPES.has(type) && !Number.isInteger(n)) return INVALID;
    return n;
  }
  const s = String(textVal ?? rawVal).trim();
  return s === '' ? null : s;
}

/** Rows ready to send, with the chosen facility filled in when the file has none. */
function buildPayload() {
  const p = state.parsed;
  const facility = $('facility').value;
  return p.rows.map(r => {
    const { __invalid, ...row } = r;
    if (p.needsFacility) row.pharmacy = facility;
    return row;
  });
}

/* ─────────────────────────────────────────────
   PREVIEW & UPLOAD
───────────────────────────────────────────── */
function invalidatePreview() {
  state.preview = null;
  $('preview').hidden = true;
  $('upload-result').textContent = '';
  $('upload-btn').disabled = false;
}

function resetUpload(full) {
  invalidatePreview();
  state.parsed = null;
  $('upload-form').reset();
  $('facility-field').hidden = true;
  $('upload-error').textContent = '';
  if (full) { state.targets = []; state.columns = null; }
}

/** Checks inputs; returns an error message or '' when ready. */
function inputProblem() {
  if (!currentTarget())  return { el: $('target'), msg: 'Choose a table.' };
  if (!state.columns)    return { el: $('target'), msg: 'Still loading the table\'s columns. Try again in a moment.' };
  if (!$('file').files[0]) return { el: $('file'), msg: 'Choose a spreadsheet to upload.' };
  if (!state.parsed)     return { el: $('file'), msg: $('upload-error').textContent || 'The file could not be read.' };
  if (state.parsed.needsFacility && !$('facility').value) {
    return { el: $('facility'), msg: 'Choose the facility these rows belong to.' };
  }
  if (state.parsed.invalidCount) {
    return { el: $('file'), msg: `${state.parsed.invalidCount} row(s) have values that don't fit the column type. Fix the file and choose it again.\n${state.parsed.errors.join('\n')}` };
  }
  if (!state.parsed.rows.length) return { el: $('file'), msg: 'The file has no data rows under the header row.' };
  return null;
}

async function runPreview() {
  $('upload-error').textContent = '';
  const problem = inputProblem();
  if (problem) {
    problem.el.setAttribute('aria-invalid', 'true');
    $('upload-error').textContent = problem.msg;
    problem.el.focus();
    return false;
  }
  setBusy(true, 'Checking the file against the database…');
  const { data, error } = await sb.rpc('admin_upsert_rows', {
    p_table:     currentTarget().table_name,
    p_rows:      buildPayload(),
    p_file_name: state.parsed.fileName,
    p_dry_run:   true,
  });
  setBusy(false);
  if (error) { $('upload-error').textContent = `Preview failed: ${error.message}`; return false; }
  state.preview = data;
  renderPreview();
  return true;
}

$('preview-btn').addEventListener('click', runPreview);

$('upload-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (state.busy) return;
  if (!state.preview) {
    if (await runPreview()) {
      $('upload-result').textContent = 'Check the preview above, then choose Upload again to apply it.';
      $('preview').querySelector('h2').scrollIntoView({ block: 'start' });
    }
    return;
  }

  setBusy(true, 'Uploading…');
  $('upload-btn').disabled = true;  // prevent a double post
  const { data, error } = await sb.rpc('admin_upsert_rows', {
    p_table:     currentTarget().table_name,
    p_rows:      buildPayload(),
    p_file_name: state.parsed.fileName,
    p_dry_run:   false,
  });
  setBusy(false);
  if (error) {
    $('upload-btn').disabled = false;
    $('upload-error').textContent = `Upload failed: ${error.message}`;
    return;
  }
  const label = currentTarget().label;
  resetUpload(false);
  await onTargetChange();
  $('upload-result').textContent =
    `Done. ${label}: ${fmt(data.updated)} updated, ${fmt(data.inserted)} added` +
    (data.skipped ? `, ${fmt(data.skipped)} skipped (blank key)` : '') + '.';
  loadLog();
});

function setBusy(on, msg) {
  state.busy = on;
  $('preview-btn').disabled = on;
  $('upload-btn').disabled  = on;
  $('upload-form').setAttribute('aria-busy', String(on));
  setStatus(on ? msg : '');
}

const fmt = n => Number(n || 0).toLocaleString();

function renderPreview() {
  const p = state.parsed, d = state.preview;
  const items = [
    `${fmt(d.received)} data rows read (header on row ${p.headerRow}).`,
    `${fmt(d.updated)} existing rows will be overwritten.`,
    `${fmt(d.inserted)} new rows will be added.`,
  ];
  if (d.skipped)    items.push(`${fmt(d.skipped)} rows will be skipped because a key column is blank.`);
  if (d.duplicates) items.push(`${fmt(d.duplicates)} rows repeat a key already in the file; the last one wins.`);

  const byFacility = countBy(buildPayload(), r => r.pharmacy || '(blank)');
  if (byFacility.size) {
    items.push('By facility: ' + [...byFacility].map(([k, v]) => `${k} ${fmt(v)}`).join(', ') + '.');
  }
  $('summary').replaceChildren(...items.map(t => el('li', t)));

  const mapping = $('mapping');
  mapping.replaceChildren(
    el('p', `Columns written: ${p.mapping.map(m => m.header).join(', ')}` +
            (p.needsFacility ? `, Pharmacy (set to ${$('facility').value})` : '') + '.')
  );
  if (p.ignored.length) {
    mapping.append(el('p', `Ignored (no matching column in the table): ${p.ignored.join(', ')}.`));
  }
  mapping.append(el('p', 'Blank cells in these columns will clear the existing value.', 'hint'));

  const cols = p.mapping.map(m => m.column);
  if (p.needsFacility) cols.unshift('pharmacy');
  const sample = buildPayload().slice(0, SAMPLE_ROWS);
  const table  = $('sample-table');
  table.tHead.replaceChildren(el('tr', null, null, cols.map(c => {
    const th = el('th', prettyName(c)); th.scope = 'col'; return th;
  })));
  table.tBodies[0].replaceChildren(...sample.map(r =>
    el('tr', null, null, cols.map(c => el('td', r[c] == null ? '' : String(r[c]))))));
  $('sample-caption').textContent = `First ${sample.length} of ${fmt(p.rows.length)} rows`;

  $('preview').hidden = false;
  $('upload-btn').disabled = false;
}

/* ─────────────────────────────────────────────
   UPLOAD LOG
───────────────────────────────────────────── */
async function loadLog() {
  const { data, error } = await sb.from('upload_log')
    .select('uploaded_at, user_email, target_table, file_name, rows_received, updated, inserted, skipped')
    .order('uploaded_at', { ascending: false }).limit(10);
  const body = $('log-table').tBodies[0];
  if (error) { body.replaceChildren(el('tr', null, null, [cell(`Couldn't load: ${error.message}`, 8)])); return; }
  if (!data.length) { body.replaceChildren(el('tr', null, null, [cell('No uploads yet.', 8)])); return; }
  body.replaceChildren(...data.map(r => el('tr', null, null, [
    el('td', new Date(r.uploaded_at).toLocaleString()),
    el('td', r.user_email || ''),
    el('td', r.target_table),
    el('td', r.file_name || ''),
    el('td', fmt(r.rows_received)),
    el('td', fmt(r.updated)),
    el('td', fmt(r.inserted)),
    el('td', fmt(r.skipped)),
  ])));
}

/* ─────────────────────────────────────────────
   HELPERS
───────────────────────────────────────────── */
function el(tag, text, className, children) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  if (children) node.append(...children);
  return node;
}

function cell(text, colSpan) {
  const td = el('td', text);
  td.colSpan = colSpan;
  return td;
}

function countBy(arr, fn) {
  const m = new Map();
  for (const x of arr) { const k = fn(x); m.set(k, (m.get(k) || 0) + 1); }
  return m;
}
