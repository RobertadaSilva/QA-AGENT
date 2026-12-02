import 'dotenv/config';
import fetch from 'node-fetch';

const ASANA_TOKEN = process.env.ASANA_TOKEN;
if (!ASANA_TOKEN) {
  console.error('❌ ASANA_TOKEN não configurado no .env');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${ASANA_TOKEN}` };
const TIMEOUT_MS = 15000;
const MAX_RETRIES = 3;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url, options = {}, retries = MAX_RETRIES) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, options);
      return res;
    } catch (err) {
      const isLast = attempt === retries;
      const isTimeout = err.name === 'AbortError';
      const msg = isTimeout ? 'timeout (15s)' : err.message;
      if (isLast) throw new Error(`Falha após ${retries} tentativas (último erro: ${msg})`);
      console.log(`   ⚠️  Tentativa ${attempt}/${retries} falhou (${msg}). Retentando em ${attempt * 2}s...`);
      await new Promise(r => setTimeout(r, attempt * 2000));
    }
  }
}

export async function getTask(taskId) {
  const res = await fetchWithRetry(`https://app.asana.com/api/1.0/tasks/${taskId}?opt_fields=name,notes,custom_fields.name,custom_fields.display_value`, { headers });
  if (!res.ok) throw new Error(`Asana API ${res.status}: ${res.statusText}`);
  const data = await res.json();
  return data.data;
}

export async function getSubtasks(taskId) {
  const res = await fetchWithRetry(`https://app.asana.com/api/1.0/tasks/${taskId}/subtasks?opt_fields=name,notes,completed`, { headers });
  if (!res.ok) return [];
  const data = await res.json();
  return data.data || [];
}

function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// Formatação inline: [link](url), **negrito**, *itálico*, ~~riscado~~
function inline(s, rich) {
  if (!rich) return esc(s);
  return s.split(/(`[^`]+`)/).map(part => {
    if (/^`[^`]+`$/.test(part)) return esc(part.slice(1, -1)); // crases viram texto normal
    return esc(part)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, t, u) => `<a href="${u.replace(/"/g, '&quot;')}">${t}</a>`)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(.+?)~~/g, '<s>$1</s>');
  }).join('');
}

export function mdToAsanaHtml(md, { rich = true } = {}) {
  const lines = md.replace(/\r/g, '').split('\n');
  let html = '';
  const stack = []; // listas abertas: { type, indent }
  let tableHeaders = null;
  let pendingBlank = false;
  let quote = null;
  const fmt = s => inline(s, rich);

  function closeLists(toIndent = -1) {
    while (stack.length && stack[stack.length - 1].indent > toIndent) {
      html += `</li></${stack.pop().type}>`;
    }
  }
  function flushQuote() {
    if (quote) { html += `<blockquote>${quote.join('\n')}</blockquote>`; quote = null; }
  }
  function listItem(type, indent, text) {
    closeLists(indent);
    const top = stack[stack.length - 1];
    if (top && top.indent === indent) {
      if (top.type === type) html += '</li>';
      else { html += `</li></${stack.pop().type}>`; html += `<${type}>`; stack.push({ type, indent }); }
    } else {
      html += `<${type}>`;
      stack.push({ type, indent });
    }
    html += `<li>${fmt(text)}`;
  }

  for (const line of lines) {
    const t = line.trim();
    const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;

    // Blocos de código ``` não são usados: as cercas são ignoradas e o conteúdo vira texto normal
    if (/^```/.test(t)) continue;

    // Citações >
    if (/^>/.test(t)) {
      closeLists();
      const q = t.replace(/^>\s?/, '');
      const item = q.match(/^(?:[-*]|\d+\.)\s+(.*)/);
      (quote ||= []).push(item ? `• ${fmt(item[1])}` : fmt(q));
      continue;
    }
    flushQuote();

    if (t === '') { pendingBlank = true; tableHeaders = null; continue; }

    const ul = t.match(/^[-*+]\s+(?:\[[ xX]\]\s+)?(.*)/);
    const ol = t.match(/^\d+[.)]\s+(.*)/);
    const isTable = /^\|.*\|$/.test(t);
    const isHr = /^([━─\-*_])\1{2,}$/.test(t.replace(/\s/g, ''));

    // Linha em branco encerra listas, a menos que a próxima linha continue a lista
    if (pendingBlank) {
      if (!(stack.length && (ul || ol || indent > 0) && !isHr)) { closeLists(); html += '\n'; }
      pendingBlank = false;
    }

    if (isTable) {
      if (/^\|[\s\-:|]+\|$/.test(t)) continue;
      const cells = t.split('|').slice(1, -1).map(c => c.trim());
      if (!tableHeaders) {
        tableHeaders = cells;
        closeLists();
        html += `<strong>${fmt(cells.join(' | '))}</strong>\n`;
      } else {
        listItem('ul', 0, cells.join(' | '));
      }
      continue;
    }
    tableHeaders = null;

    if (/^#{1,6}\s/.test(t)) {
      closeLists();
      const level = t.match(/^#+/)[0].length === 1 ? 1 : 2;
      html += `<h${level}>${fmt(t.replace(/^#+\s*/, ''))}</h${level}>`;
    } else if (isHr) {
      closeLists(); html += '<hr/>';
    } else if (ul) {
      listItem('ul', indent, ul[1]);
    } else if (ol) {
      listItem('ol', indent, ol[1]);
    } else if (stack.length && indent > 0) {
      html += '\n' + fmt(t); // continuação do item de lista
    } else {
      closeLists(); html += fmt(t) + '\n';
    }
  }
  flushQuote();
  closeLists();
  return `<body>${html}</body>`;
}

function buildNotes(notes, opts) {
  let htmlNotes = mdToAsanaHtml(notes, opts);
  const MAX = 60000;
  if (Buffer.byteLength(htmlNotes) > MAX) {
    const truncated = notes.slice(0, Math.floor(MAX * 0.7));
    const lastSection = truncated.lastIndexOf('\n## ');
    const cut = lastSection > 0 ? truncated.slice(0, lastSection) : truncated;
    htmlNotes = mdToAsanaHtml(cut + '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n⚠️ Documento truncado por limite do Asana.', opts);
  }
  return htmlNotes;
}

async function postTask(data) {
  const res = await fetchWithRetry('https://app.asana.com/api/1.0/tasks', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data })
  });
  return res.json();
}

export async function createTask({ projectId, sectionId, name, notes }) {
  const base = { name, projects: [projectId], memberships: [{ project: projectId, section: sectionId }] };
  let data = await postTask({ ...base, html_notes: buildNotes(notes) });
  // Se o Asana rejeitar o HTML (ex.: formatação inline mal aninhada), reenvia sem formatação inline
  if (data.errors && data.errors.some(e => /html|xml/i.test(e.message))) {
    console.log('   ⚠️  Asana rejeitou o HTML formatado, reenviando com formatação simplificada...');
    data = await postTask({ ...base, html_notes: buildNotes(notes, { rich: false }) });
  }
  if (data.errors) throw new Error(data.errors.map(e => e.message).join('; '));
  return data.data;
}

// export async function commentOnTask(taskId, message) {
//   const res = await fetch(`https://app.asana.com/api/1.0/tasks/${taskId}/stories`, {
//     method: 'POST',
//     headers: { ...headers, 'Content-Type': 'application/json' },
//     body: JSON.stringify({ data: { text: message } })
//   });
//   return res.json();
// }

export async function addTag(taskGid, tagGid) {
  const res = await fetchWithRetry(`https://app.asana.com/api/1.0/tasks/${taskGid}/addTag`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: { tag: tagGid } })
  });
  if (!res.ok) throw new Error(`Erro ao adicionar tag: ${res.status}`);
}