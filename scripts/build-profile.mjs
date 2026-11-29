// Builds the SVGs used by the profile README. No dependencies; needs Node 20+.
//   GH_TOKEN=... node scripts/build-profile.mjs
// Contribution days are cut at midnight in TIME_ZONE, not UTC.

import { mkdir, writeFile } from "node:fs/promises";

const USER = process.env.PROFILE_USER || "jagguvarma15";
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const TIME_ZONE = "America/New_York";
const WEEKS = 52;
const OUT = new URL("../assets/", import.meta.url);

const FEATURED = [
  {
    repo: "batman",
    pitch: "Proactive coding agent. Takes a request where your team talks, works it in its own Claude session and worktree, then opens the PR. People merge.",
  },
  {
    repo: "researchscout",
    pitch: "Scores, clusters and summarizes new AI/ML papers and their signals to separate breakthrough from noise.",
  },
  {
    repo: "agent-scaffold",
    pitch: "Turns markdown agent specifications into complete, runnable agent projects in your language of choice.",
  },
];

// Illustrative session shown in the hero.
const HERO_TICKETS = [
  { id: "T41", title: "add retry budget to the tool router", status: "PR opened", tone: "ok", note: "ci green" },
  { id: "T42", title: "stream partial results from MCP gateway", status: "working", tone: "busy", note: "12m in" },
  { id: "T43", title: "bump vLLM and re-run latency evals", status: "blocked", tone: "stop", note: "needs 1 answer" },
];

const LANG_COLORS = { TypeScript: "#3178c6", Python: "#3572A5", Go: "#00ADD8", Rust: "#dea584", JavaScript: "#f1e05a" };
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";

// ---------- GitHub API ----------

async function gql(query, variables) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: `bearer ${TOKEN}`, "content-type": "application/json", "user-agent": "profile-readme-build" },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.data && !body.errors) return body.data;
    if (attempt >= 3) throw new Error(`GraphQL failed (${res.status}): ${JSON.stringify(body.errors || body).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
}

// ---------- dates ----------

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const dayKey = (instant) => dayFormat.format(new Date(instant)); // "2026-11-28" in TIME_ZONE
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekday = (key) => new Date(`${key}T00:00:00Z`).getUTCDay();

// ---------- contributions ----------

async function loadContributions() {
  const today = dayKey(Date.now());
  const start = addDays(today, -weekday(today) - (WEEKS - 1) * 7); // a Sunday
  // Midnight in TIME_ZONE on `start` is at most 5 hours after UTC midnight; start a day early and filter by key.
  const from = new Date(Date.parse(`${start}T00:00:00Z`) - 86400000).toISOString();
  const to = new Date().toISOString();

  const head = await gql(
    `query($login:String!,$from:DateTime!,$to:DateTime!){
      user(login:$login){ id
        contributionsCollection(from:$from,to:$to){
          commitContributionsByRepository(maxRepositories:100){
            repository{ name nameWithOwner owner{login} defaultBranchRef{name} }
            contributions{ totalCount }
          }
        }
      }
    }`,
    { login: USER, from, to },
  );
  const userId = head.user.id;
  const repos = head.user.contributionsCollection.commitContributionsByRepository;

  const counts = new Map();
  const add = (key, n = 1) => {
    if (key >= start && key <= today) counts.set(key, (counts.get(key) || 0) + n);
  };
  const commitsByRepo = {};
  let fallbackRepos = 0;

  await Promise.all(
    repos.map(async ({ repository: r, contributions }) => {
      let stamps = [];
      try {
        if (r.defaultBranchRef) stamps = await commitTimes(r.owner.login, r.name, userId, from);
      } catch (err) {
        console.warn(`history unavailable for ${r.nameWithOwner}: ${err.message}`);
      }
      if (stamps.length) {
        for (const t of stamps) add(dayKey(t));
        commitsByRepo[r.nameWithOwner] = stamps.length;
      } else {
        // No timestamps (for example a private repo this token cannot read): keep GitHub's own day counts.
        fallbackRepos++;
        commitsByRepo[r.nameWithOwner] = contributions.totalCount;
        for (const d of await commitDaysFallback(r.nameWithOwner, from, to)) add(dayKey(d.occurredAt), d.commitCount);
      }
    }),
  );

  for (const field of ["pullRequestContributions", "issueContributions", "pullRequestReviewContributions", "repositoryContributions"]) {
    for (const t of await pagedOccurredAt(field, from, to)) add(dayKey(t));
  }

  const days = [];
  for (let k = start; k <= today; k = addDays(k, 1)) days.push({ key: k, count: counts.get(k) || 0 });
  return { days, today, commitsByRepo, fallbackRepos };
}

async function commitTimes(owner, name, userId, since) {
  const out = [];
  let after = null;
  do {
    const data = await gql(
      `query($owner:String!,$name:String!,$id:ID!,$since:GitTimestamp!,$after:String){
        repository(owner:$owner,name:$name){ defaultBranchRef{ target{ ... on Commit{
          history(first:100,after:$after,since:$since,author:{id:$id}){ pageInfo{hasNextPage endCursor} nodes{authoredDate} }
        }}}}
      }`,
      { owner, name, id: userId, since, after },
    );
    const h = data.repository?.defaultBranchRef?.target?.history;
    if (!h) break;
    out.push(...h.nodes.map((n) => n.authoredDate));
    after = h.pageInfo.hasNextPage ? h.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function commitDaysFallback(nameWithOwner, from, to) {
  const data = await gql(
    `query($login:String!,$from:DateTime!,$to:DateTime!){ user(login:$login){ contributionsCollection(from:$from,to:$to){
      commitContributionsByRepository(maxRepositories:100){ repository{nameWithOwner}
        contributions(first:100,orderBy:{field:OCCURRED_AT,direction:DESC}){ nodes{occurredAt commitCount} } } } } }`,
    { login: USER, from, to },
  );
  const hit = data.user.contributionsCollection.commitContributionsByRepository.find((x) => x.repository.nameWithOwner === nameWithOwner);
  return hit ? hit.contributions.nodes : [];
}

async function pagedOccurredAt(field, from, to) {
  const out = [];
  let after = null;
  do {
    const data = await gql(
      `query($login:String!,$from:DateTime!,$to:DateTime!,$after:String){ user(login:$login){ contributionsCollection(from:$from,to:$to){
        ${field}(first:100,after:$after){ pageInfo{hasNextPage endCursor} nodes{occurredAt} } } } }`,
      { login: USER, from, to, after },
    );
    const page = data.user.contributionsCollection[field];
    out.push(...page.nodes.map((n) => n.occurredAt));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function loadRepos() {
  const data = await gql(
    `query($login:String!){ user(login:$login){ ${FEATURED.map(
      (f, i) => `r${i}: repository(name:${JSON.stringify(f.repo)}){ name stargazerCount primaryLanguage{name} }`,
    ).join(" ")} } }`,
    { login: USER },
  );
  return FEATURED.map((f, i) => ({ ...f, ...data.user[`r${i}`] }));
}

// ---------- SVG helpers ----------

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (n) => n.toLocaleString("en-US");

function wrap(text, max) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && (line + " " + word).length > max) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

// Shared light/dark tokens. Each SVG paints its own background so it stays readable on any page theme.
const THEME_CSS = `
  .bg{fill:#ffffff;stroke:#d0d7de}.fg{fill:#1f2328}.mute{fill:#656d76}.accent{fill:#9a6700}
  .l0{fill:#ebedf0}.l1{fill:#f7e3a1}.l2{fill:#eac54f}.l3{fill:#bf8700}.l4{fill:#7d4e00}
  @media (prefers-color-scheme: dark){
    .bg{fill:#0d1117;stroke:#30363d}.fg{fill:#e6edf3}.mute{fill:#8b949e}.accent{fill:#f5c518}
    .l0{fill:#161b22}.l1{fill:#3d3209}.l2{fill:#6b560c}.l3{fill:#b8900f}.l4{fill:#f5c518}
  }`;

// ---------- hero ----------

function heroSvg() {
  const W = 840, H = 318;
  const tone = { ok: "#3fb950", busy: "#f5c518", stop: "#f85149" };
  const rows = HERO_TICKETS.map((t, i) => {
    const y = 204 + i * 26;
    return `<text y="${y}" class="m">
    <tspan x="36" fill="#8b949e">${esc(t.id)}</tspan>
    <tspan x="84" fill="#e6edf3">${esc(t.title)}</tspan>
    <tspan x="470" fill="${tone[t.tone]}">${esc(t.status)}</tspan>
    <tspan x="600" fill="#8b949e">${esc(t.note)}</tspan></text>`;
  }).join("\n  ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Jagadesh Varma - AI Engineer. Agents, MCP, LLM systems.">
  <style>
    .m{font:14px ${MONO}}
    .name{font:700 34px ${MONO};fill:#ffffff;letter-spacing:-.5px}
    .cursor{animation:blink 1.1s steps(1) infinite}
    @keyframes blink{50%{opacity:0}}
    @media (prefers-reduced-motion: reduce){.cursor{animation:none}}
  </style>
  <rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="10" fill="#0d1117" stroke="#30363d"/>
  <path d="M.5 38.5h${W - 1}" stroke="#21262d"/>
  <circle cx="24" cy="20" r="5.5" fill="#30363d"/><circle cx="44" cy="20" r="5.5" fill="#30363d"/><circle cx="64" cy="20" r="5.5" fill="#f5c518"/>
  <text x="${W / 2}" y="24" text-anchor="middle" fill="#8b949e" style="font:12px ${MONO}">${esc(USER)} ~ batman</text>
  <text x="36" y="92" class="name">Jagadesh Varma</text>
  <text x="36" y="120" class="m" fill="#8b949e">AI Engineer  /  United States  /  Agents, MCP, LLM systems</text>
  <text x="36" y="168" class="m"><tspan fill="#f5c518">$</tspan><tspan fill="#e6edf3"> batman status</tspan></text>
  ${rows}
  <text x="36" y="${204 + HERO_TICKETS.length * 26 + 10}" class="m" fill="#f5c518">$</text>
  <rect class="cursor" x="54" y="${204 + HERO_TICKETS.length * 26 - 3}" width="9" height="17" fill="#e6edf3"/>
</svg>
`;
}

// ---------- project cards ----------

function cardSvg(repo, commits) {
  // Drawn small so the text stays readable when three cards share one row.
  const W = 300, H = 196;
  const lang = repo.primaryLanguage?.name;
  const lines = wrap(repo.pitch, 38).slice(0, 5);
  const right = repo.stargazerCount >= 10 ? `${num(repo.stargazerCount)} stars` : commits ? `${num(commits)} commits this year` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(repo.name)}: ${esc(repo.pitch)}">
  <style>${THEME_CSS}
    .name{font:700 19px ${MONO}}.body{font:13px ${SANS}}.meta{font:12px ${SANS}}
  </style>
  <rect class="bg" x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="10"/>
  <rect class="accent" x="20" y="24" width="4" height="18" rx="2"/>
  <text class="name fg" x="34" y="40">${esc(repo.name)}</text>
  ${lines.map((l, i) => `<text class="body mute" x="20" y="${70 + i * 19}">${esc(l)}</text>`).join("\n  ")}
  ${lang ? `<circle cx="25" cy="${H - 24}" r="5" fill="${LANG_COLORS[lang] || "#8b949e"}"/><text class="meta mute" x="36" y="${H - 20}">${esc(lang)}</text>` : ""}
  ${right ? `<text class="meta mute" x="${W - 20}" y="${H - 20}" text-anchor="end">${esc(right)}</text>` : ""}
</svg>
`;
}

// ---------- activity graph ----------

function activitySvg({ days, today }) {
  const CELL = 12, STEP = 15, LEFT = 46, TOP = 78, W = 840;
  const H = TOP + 7 * STEP + 38;
  const total = days.reduce((s, d) => s + d.count, 0);

  const active = days.filter((d) => d.count > 0).map((d) => d.count).sort((a, b) => a - b);
  const q = (p) => active[Math.min(active.length - 1, Math.floor(p * active.length))] || 1;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const level = (c) => (c === 0 ? 0 : c <= cuts[0] ? 1 : c <= cuts[1] ? 2 : c <= cuts[2] ? 3 : 4);

  let longest = 0, run = 0;
  for (const d of days) {
    run = d.count ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  let current = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].count) current++;
    else if (days[i].key !== today) break; // an empty today does not end the streak yet
  }
  const busiest = days.reduce((a, b) => (b.count > a.count ? b : a), days[0]);

  const monthName = (key) => new Date(`${key}T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const cells = [], months = [];
  let lastMonth = "", lastLabelCol = -9;
  days.forEach((d, i) => {
    const col = Math.floor(i / 7), row = i % 7;
    if (row === 0) {
      const m = d.key.slice(0, 7);
      if (m !== lastMonth && col - lastLabelCol >= 3) {
        months.push(`<text class="small mute" x="${LEFT + col * STEP}" y="${TOP - 8}">${monthName(d.key)}</text>`);
        lastLabelCol = col;
      }
      lastMonth = m;
    }
    cells.push(`<rect class="l${level(d.count)}" x="${LEFT + col * STEP}" y="${TOP + row * STEP}" width="${CELL}" height="${CELL}" rx="2.5"><title>${d.key}: ${d.count}</title></rect>`);
  });

  const stat = (x, value, label) =>
    `<text x="${x}" y="34" text-anchor="end"><tspan class="statv fg">${esc(value)}</tspan><tspan class="small mute" dx="6">${esc(label)}</tspan></text>`;
  const legendX = W - 24 - 32 - 5 * STEP;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${num(total)} contributions in the last year, days counted in Eastern time">
  <style>${THEME_CSS}
    .title{font:600 15px ${SANS}}.statv{font:600 14px ${MONO}}.small{font:11px ${SANS}}
  </style>
  <rect class="bg" x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="10"/>
  <text x="24" y="34"><tspan class="title accent">${num(total)}</tspan><tspan class="title fg" dx="6">contributions in the last year</tspan></text>
  ${stat(W - 24, `${longest}d`, "longest streak")}
  ${stat(W - 170, `${current}d`, "current streak")}
  ${stat(W - 316, num(busiest.count), "busiest day")}
  ${months.join("")}
  <text class="small mute" x="24" y="${TOP + 1 * STEP + 10}">Mon</text><text class="small mute" x="24" y="${TOP + 3 * STEP + 10}">Wed</text><text class="small mute" x="24" y="${TOP + 5 * STEP + 10}">Fri</text>
  ${cells.join("")}
  <text class="small mute" x="24" y="${H - 16}">Days counted in Eastern time (${TIME_ZONE})</text>
  <text class="small mute" x="${legendX - 8}" y="${H - 16}" text-anchor="end">Less</text>
  ${[0, 1, 2, 3, 4].map((l) => `<rect class="l${l}" x="${legendX + l * STEP}" y="${H - 26}" width="${CELL}" height="${CELL}" rx="2.5"/>`).join("")}
  <text class="small mute" x="${W - 24}" y="${H - 16}" text-anchor="end">More</text>
</svg>
`;
}

// ---------- main ----------

if (!TOKEN) {
  console.error("Set GH_TOKEN (for example: GH_TOKEN=$(gh auth token) node scripts/build-profile.mjs)");
  process.exit(1);
}

const [activity, repos] = await Promise.all([loadContributions(), loadRepos()]);
await mkdir(OUT, { recursive: true });
await writeFile(new URL("hero.svg", OUT), heroSvg());
await writeFile(new URL("activity.svg", OUT), activitySvg(activity));
for (const repo of repos) {
  await writeFile(new URL(`card-${repo.name}.svg`, OUT), cardSvg(repo, activity.commitsByRepo[`${USER}/${repo.name}`]));
}
const total = activity.days.reduce((s, d) => s + d.count, 0);
console.log(`wrote assets: ${total} contributions over ${activity.days.length} days (${TIME_ZONE}); ${activity.fallbackRepos} repo(s) used GitHub's day counts`);
