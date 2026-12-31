import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DAY = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 7;
const ACTIVE_DAYS = 183;
const RECHECK_DAYS = 30;
const MARKER = '<!-- pr-triage -->';
const CLOSED_LABEL = 'auto-closed';
const WAITING_LABEL = 'needs-info';
const MAINTAINER = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const BOT = 'github-actions[bot]';

const DOCS = `https://github.com/${process.env.GITHUB_REPOSITORY}/blob/main`;
const GUIDELINES = `[contribution guidelines](${DOCS}/CONTRIBUTING.md)`;

const REPO_HOSTS = ['github.com', 'gitlab.com', 'codeberg.org', 'bitbucket.org'];
const TESTIMONIAL_HOSTS = [
  'x.com', 'twitter.com', 'linkedin.com', 'reddit.com', 'redd.it', 'news.ycombinator.com',
  'bsky.app', 'threads.net', 'threads.com', 'mastodon.social', 'youtube.com', 'youtu.be',
  'producthunt.com', 'dev.to', 'medium.com', 'hashnode.dev', 'stackoverflow.com', 'facebook.com',
];

const parseUrl = (value) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};
const hostOf = (value) => parseUrl(value)?.hostname.toLowerCase().replace(/^(www|old|m)\./, '') ?? '';
const onHost = (value, hosts) => hosts.some((host) => hostOf(value) === host || hostOf(value).endsWith(`.${host}`));
const normalise = (value) => {
  const url = parseUrl(value);
  return url ? `${hostOf(value)}${url.pathname.replace(/\/+$/, '')}${url.hash}`.toLowerCase() : value;
};
const linksIn = (text) => (text.match(/https?:\/\/[^\s)<>\]"'`]+/g) ?? []).map((link) => link.replace(/[.,;:]+$/, ''));
const visible = (body) => (body ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/\r/g, '');

const repoOf = (value) => {
  if (!REPO_HOSTS.includes(hostOf(value))) return null;
  const [owner, name] = parseUrl(value).pathname.split('/').filter(Boolean);
  return owner && name ? { host: hostOf(value), owner, name: name.replace(/\.git$/, '') } : null;
};

const kindOf = (section) => {
  if (/dx tools|community tools/i.test(section)) return 'tool';
  if (/community starters|migration tools/i.test(section)) return 'starter';
  if (/guides|articles|courses|videos/i.test(section)) return 'article';
  return 'other';
};

const SECTIONS = {
  tool: 'Community Tools and Supabase DX Tools',
  starter: 'Community Starters and Data Migration Tools',
};

const entryIn = (line) => {
  const match = line.match(/^\s*[-*]\s+\[(.+?)\]\((https?:\/\/[^\s)]+)\)/);
  return match ? { title: match[1], url: match[2], text: line } : null;
};

export const newEntries = (patch, readme) => {
  const lines = readme.split('\n');
  const removed = [];
  const added = [];
  let lineNumber = 0;
  for (const line of patch.split('\n')) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      continue;
    }
    if (line.startsWith('-')) {
      const entry = entryIn(line.slice(1));
      if (entry) removed.push(entry);
      continue;
    }
    if (line.startsWith('+')) {
      const entry = entryIn(line.slice(1));
      if (entry) added.push({ ...entry, lineNumber });
    }
    if (!line.startsWith('\\')) lineNumber += 1;
  }
  const known = (entry) =>
    removed.some((old) => old.title === entry.title || normalise(old.url) === normalise(entry.url));
  return added
    .filter((entry) => !known(entry))
    .map((entry) => {
      const heading = lines.slice(0, entry.lineNumber).reverse().find((line) => /^## /.test(line)) ?? '';
      const section = heading.replace(/^## /, '').trim();
      return { ...entry, kind: kindOf(section) };
    });
};

const appliesTo = (heading, kinds) => {
  if (/starters/i.test(heading)) return kinds.includes('starter');
  if (/tools|testimonials/i.test(heading)) return kinds.includes('tool');
  if (/articles|guides/i.test(heading)) return kinds.includes('article');
  return true;
};

const checklist = (body, kinds) => {
  let heading = '';
  const boxes = [];
  for (const line of body.split('\n')) {
    if (/^#{1,6}\s/.test(line)) heading = line;
    const box = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)/);
    if (box && appliesTo(heading, kinds)) boxes.push({ ticked: box[1] !== ' ', linted: /awesome-lint/i.test(box[2]) });
  }
  return boxes;
};

const testimonialLinks = (body, entry, repo) => {
  const section = body.match(/^#{1,6}[^\n]*testimonials?[^\n]*\n([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/im)?.[1] ?? '';
  const own = (link) => {
    const linked = repoOf(link);
    if (linked) return linked.owner.toLowerCase() === repo?.owner.toLowerCase();
    return hostOf(link) === hostOf(entry.url);
  };
  return [
    ...linksIn(body).filter((link) => onHost(link, TESTIMONIAL_HOSTS)),
    ...linksIn(section).filter((link) => !own(link)),
  ];
};

export const evaluate = async ({ body: rawBody, files, readme, listed, lookUpRepo, now = Date.now() }) => {
  const close = [];
  const ask = [];
  const body = visible(rawBody);
  const readmeFile = files.find((file) => file.filename === 'README.md');

  if (files.length > 0 && files.every((file) => file.status === 'added' && !/\.md$|^\.github\//i.test(file.filename))) {
    close.push('It only adds new files. This repository is a list, so a suggestion is a line in `README.md`.');
    return { close, ask, entries: [] };
  }
  if (!readmeFile?.patch) return { close, ask, entries: [] };

  const entries = newEntries(readmeFile.patch, readme);
  if (entries.length === 0) return { close, ask, entries };

  for (const entry of entries) {
    const name = `**${entry.title.replace(/[@`*[\]<>]/g, '').slice(0, 100)}**`;
    if (listed.has(normalise(entry.url))) close.push(`${name} is already on the list.`);
    if ([...(parseUrl(entry.url)?.searchParams.keys() ?? [])].some((key) => /^(utm_|ref$|via$|aff)/i.test(key))) {
      ask.push(`Remove the tracking parameters from the link for ${name}.`);
    }
    if (entry.kind !== 'tool' && entry.kind !== 'starter') continue;

    const direct = repoOf(entry.url);
    const repo = direct ?? [...linksIn(entry.text), ...linksIn(body)].map(repoOf).find(Boolean);
    if (!repo) {
      close.push(`${name} has no link to an open-source repository, which is required for ${SECTIONS[entry.kind]}.`);
    } else if (!direct) {
      ask.push(`Link ${name} straight to its open-source repository instead of its website.`);
    } else {
      const found = await lookUpRepo(repo);
      if (found?.missing) close.push(`The repository for ${name} is not public.`);
      else if (found?.archived) close.push(`The repository for ${name} is archived.`);
      else if (found?.docsOnly) close.push(`The repository for ${name} has no source code in it.`);
      else if (found?.pushedAt && now - Date.parse(found.pushedAt) > ACTIVE_DAYS * DAY) {
        close.push(`The repository for ${name} has not been updated in the last 6 months.`);
      }
    }
    if (entry.kind === 'tool' && testimonialLinks(body, entry, repo).length === 0) {
      close.push(`${name} has no testimonial links from users who are not its creator, which is required for ${SECTIONS[entry.kind]}.`);
    }
  }

  const hosts = entries.filter((entry) => !repoOf(entry.url)).map((entry) => hostOf(entry.url));
  if (new Set(hosts).size < hosts.length) ask.push('Pick the one most useful link from each site. This pull request adds several from the same one.');

  const boxes = checklist(body, entries.map((entry) => entry.kind));
  if (boxes.length === 0) {
    ask.push(`Fill in the [pull request template](${DOCS}/.github/pull_request_template.md). The description has no checklist.`);
  } else if (boxes.some((box) => !box.ticked && !box.linted)) {
    ask.push('Finish the checklist. Some items that apply to this suggestion are not ticked.');
  }
  return { close, ask, entries };
};

const list = (reasons) => reasons.map((reason) => `- ${reason}`).join('\n');

export const closeComment = (reasons) => `${MARKER}
Thanks for the suggestion. This pull request was closed automatically because it doesn't meet the ${GUIDELINES} yet:

${list(reasons)}

**To reopen it,** edit the description. It reopens by itself once these points are met. If the fix is in the files, push it to the same branch first, then edit the description. If this looks wrong, leave a comment and the maintainer will take a look.`;

export const askComment = (reasons) => `${MARKER}
Thanks for the suggestion. A few things are missing before the maintainer can review it:

${list(reasons)}

Please update this pull request within ${GRACE_DAYS} days. After that, a weekly check closes it, and it reopens by itself once these points are met. The ${GUIDELINES} explain each one.`;

const api = async (path, { method = 'GET', body, allow = [] } = {}) => {
  const response = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
    body: body && JSON.stringify(body),
  });
  if (allow.includes(response.status)) return null;
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}`);
  return response.status === 204 ? null : response.json();
};

const every = async (path) => {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
};

const lookUpRepo = async ({ host, owner, name }) => {
  if (host !== 'github.com') return null;
  const path = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const repo = await api(path, { allow: [404, 451] });
  if (!repo) return { missing: true };
  const contents = (await api(`${path}/contents`, { allow: [404] })) ?? [];
  const docsOnly = contents.every(
    (item) => item.type === 'file' && /\.(md|txt|png|jpe?g|gif|svg|webp)$|^(licen[cs]e|\.gitignore|\.gitattributes)$/i.test(item.name),
  );
  return { archived: repo.archived, pushedAt: repo.pushed_at, docsOnly };
};

const readmeAt = async (base, ref) => {
  const file = await api(`${base}/contents/README.md?ref=${encodeURIComponent(ref)}`, { allow: [404] });
  return file ? Buffer.from(file.content, 'base64').toString('utf8') : '';
};

const changesIn = async (base, pr) => {
  if (pr.state === 'closed' && pr.head.repo) {
    const [mainBranch, branch] = [pr.base, pr.head].map((side) => `${side.user.login}:${encodeURIComponent(side.ref)}`);
    const diff = await api(`${base}/compare/${mainBranch}...${branch}`, { allow: [404] });
    if (diff?.commits.length > 0) return { files: diff.files, sha: diff.commits.at(-1).sha };
  }
  return { files: await every(`${base}/pulls/${pr.number}/files`), sha: pr.head.sha };
};

const pullRequests = async (base) => {
  const number = Number(process.env.PR_NUMBER);
  if (number > 0) {
    const pr = await api(`${base}/pulls/${number}`);
    return pr.state === 'open' || pr.labels.some((label) => label.name === CLOSED_LABEL) ? [pr] : [];
  }
  const open = await every(`${base}/pulls?state=open`);
  const closed = (await every(`${base}/issues?state=closed&labels=${CLOSED_LABEL}`)).filter(
    (issue) => issue.pull_request && Date.now() - Date.parse(issue.closed_at) < RECHECK_DAYS * DAY,
  );
  return [...open, ...(await Promise.all(closed.map((issue) => api(`${base}/pulls/${issue.number}`))))];
};

const run = async () => {
  const dryRun = process.env.DRY_RUN === 'true';
  const since = Date.parse(process.env.SINCE);
  if (Number.isNaN(since)) throw new Error('SINCE must be a date');
  const base = `repos/${process.env.GITHUB_REPOSITORY}`;
  const mainReadme = await readmeAt(base, 'main');
  const listed = new Set(linksIn(mainReadme).map(normalise));

  const triage = async (pr) => {
    const issue = `${base}/issues/${pr.number}`;
    const [comments, reviews, events] = await Promise.all([
      every(`${issue}/comments`),
      every(`${base}/pulls/${pr.number}/reviews`),
      every(`${issue}/events`),
    ]);
    const handled =
      [...comments, ...reviews].some((item) => MAINTAINER.includes(item.author_association) && item.user?.type !== 'Bot') ||
      events.some((event) => ['closed', 'reopened'].includes(event.event) && ![BOT, pr.user?.login].includes(event.actor?.login));
    if (handled) return 'left to the maintainer';
    if (pr.state === 'closed' && events.filter((event) => event.event === 'closed').at(-1)?.actor?.login !== BOT) {
      return 'closed by its author';
    }

    const changes = await changesIn(base, pr);
    const { close, ask, entries } = await evaluate({
      body: pr.body,
      files: changes.files,
      readme: await readmeAt(base, changes.sha),
      listed,
      lookUpRepo,
    });
    const labels = pr.labels.map((label) => label.name);
    const write = async (path, options) => (dryRun ? null : api(path, options));
    const say = async (text) => {
      const previous = comments.filter((comment) => comment.user?.login === BOT && comment.body.startsWith(MARKER)).at(-1);
      if (previous?.body.replace(/\r/g, '') !== text) await write(`${issue}/comments`, { method: 'POST', body: { body: text } });
    };
    const label = async (name) => {
      if (!labels.includes(name)) await write(`${issue}/labels`, { method: 'POST', body: { labels: [name] } });
    };
    const unlabel = async (name) => {
      if (labels.includes(name)) await write(`${issue}/labels/${name}`, { method: 'DELETE', allow: [404] });
    };
    const shut = async (reasons) => {
      if (pr.state === 'closed') return 'stays closed';
      await say(closeComment(reasons));
      await label(CLOSED_LABEL);
      await write(`${base}/pulls/${pr.number}`, { method: 'PATCH', body: { state: 'closed' } });
      return `closed: ${reasons.length} rule(s) not met`;
    };

    if (close.length > 0) return shut([...close, ...ask]);
    if (ask.length > 0) {
      if (pr.state === 'closed') return 'stays closed';
      const askedAt = events.filter((event) => event.event === 'labeled' && event.label?.name === WAITING_LABEL).at(-1)?.created_at;
      if (labels.includes(WAITING_LABEL) && askedAt && Date.now() - Date.parse(askedAt) > GRACE_DAYS * DAY) return shut(ask);
      await say(askComment(ask));
      await label(WAITING_LABEL);
      return `waiting for the author: ${ask.length} item(s)`;
    }
    await unlabel(WAITING_LABEL);
    if (pr.state === 'closed') {
      const reopened = await write(`${base}/pulls/${pr.number}`, { method: 'PATCH', body: { state: 'open' }, allow: [422] });
      if (!dryRun && !reopened) return 'could not be reopened, its branch is gone';
      await unlabel(CLOSED_LABEL);
      return 'reopened';
    }
    return entries.length > 0 ? 'ready for review' : 'not a new entry, left to the maintainer';
  };

  const outside = (pr) =>
    Date.parse(pr.created_at) >= since && !pr.draft && pr.user?.type !== 'Bot' && !MAINTAINER.includes(pr.author_association);
  let failed = false;
  for (const pr of (await pullRequests(base)).filter(outside)) {
    let result;
    try {
      result = await triage(pr);
    } catch (error) {
      failed = true;
      result = `failed: ${error.message}`;
    }
    const line = `#${pr.number} ${result}${dryRun ? ' (dry run)' : ''}`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
  }
  if (failed) process.exitCode = 1;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await run();
