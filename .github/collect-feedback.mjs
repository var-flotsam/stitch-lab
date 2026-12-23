// Reads the feedback sheet and posts each new row as an issue. Anyone can write to the sheet, so every row
// is untrusted: it is only ever text inside a code block, cut to length, and few are posted at a time.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const LABEL = 'feedback';
const MAX_TEXT = 2000;
const MAX_RUN = 8000;
/** New posts in one go, and in any 24 hours. Rows over the limit wait for a later run. */
const PER_RUN = 10;
const PER_DAY = 40;
const DAY_MS = 24 * 60 * 60 * 1000;
const WRAP = 90;

/** The rows of a CSV file, quotes and line breaks in cells included. */
export function parseCsv(csv) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (csv[i + 1] === '"') cell += csv[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      rows.push([...row, cell]);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

/** Plain text: no control characters, and no invisible ones that turn text around. */
const clean = (s, max) =>
  [...String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()].slice(0, max).join('');

const wrap = (s) => s.replace(new RegExp(`([^\\n]{1,${WRAP}})(?:[ ]+|(?=\\n)|$)`, 'gu'), '$1\n').replace(/\n\n/g, '\n').trimEnd();

/** A code block that nothing inside can close, so no link, picture or @name in it comes alive. */
function fenced(s) {
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${s}\n${fence}`;
}

/** The post for a row of the sheet (time, words, run record), or null if there is nothing in it. */
export function postFor([, text, run] = []) {
  const words = clean(text, MAX_TEXT);
  if (!words) return null;
  const record = clean(run, MAX_RUN);
  // The same words with the same record are one post, however often they were sent.
  const id = createHash('sha256').update(`${words}\0${record}`).digest('hex').slice(0, 16);
  const line = words.replace(/\s+/g, ' ');
  const short = [...line].slice(0, 60).join('');
  return {
    id,
    title: `Feedback: ${short}${short.length < line.length ? '…' : ''}`,
    body: `<!-- feedback:${id} -->\nSent by a player from the game.\n\n${fenced(wrap(words))}${record ? `\n\n**Run record**\n\n${fenced(record)}` : ''}`,
    labels: [LABEL],
  };
}

/** What to post now: rows with no issue yet, oldest first, within the limits. */
export function toPost(rows, issues, now = Date.now()) {
  // Only this job's own issues count, and only the mark it wrote on their first line.
  const mine = issues.filter((i) => i.user?.login === 'github-actions[bot]');
  const done = new Set(mine.map((i) => /^<!-- feedback:([0-9a-f]{16}) -->/.exec(i.body ?? '')?.[1]));
  const today = mine.filter((i) => Date.parse(i.created_at) > now - DAY_MS).length;
  const posts = [];
  for (const row of rows) {
    const post = postFor(row);
    if (!post || done.has(post.id)) continue;
    done.add(post.id);
    posts.push(post);
  }
  return posts.slice(0, Math.max(0, Math.min(PER_RUN, PER_DAY - today)));
}

async function main() {
  const { sheet } = JSON.parse(readFileSync(new URL('./feedback.json', import.meta.url), 'utf8'));
  if (!sheet) return console.log('No feedback sheet is set yet.');
  const res = await fetch(sheet);
  if (!res.ok || !res.headers.get('content-type')?.includes('text/csv')) throw new Error(`The sheet did not come back as CSV (${res.status}).`);
  const rows = parseCsv(await res.text()).slice(1);

  const api = async (path, init) => {
    const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/issues${path}`, {
      ...init,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'Content-Type': 'application/json' },
    });
    if (!r.ok) throw new Error(`GitHub answered ${r.status}.`);
    return r.json();
  };
  const issues = [];
  for (let page = 1; ; page++) {
    const some = await api(`?labels=${LABEL}&state=all&per_page=100&page=${page}`);
    issues.push(...some);
    if (some.length < 100) break;
  }
  const posts = toPost(rows, issues);
  for (const { title, body, labels } of posts) await api('', { method: 'POST', body: JSON.stringify({ title, body, labels }) });
  console.log(`${rows.length} rows, ${posts.length} new posts.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
