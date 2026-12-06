// Pulls the full 2026 NFL schedule + played results.
// Regular season: seasontype=2 weeks 1-18. Playoffs: seasontype=3 weeks 1,2,3,5 (4 = Pro Bowl).
//
// Sources, in order:
//   1. ESPN's public scoreboard, on three mirrors of the same data (site.api / site.web.api / cdn).
//      In Dec 2026 ESPN started answering 403 to site.api.espn.com from Railway's servers, which
//      silently froze scores for days — so one blocked host must never stop the sync again.
//   2. Free backup with no ESPN at all: nflverse's games.csv on GitHub (scores land within ~an hour
//      of the final whistle; it carries ESPN's game ids, so games line up with the cached schedule).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { TEAMS } from "./teams.js";

const DATA_DIR = process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
const YEAR = 2026;
const PLAYOFF_GAMES = { 1: 6, 2: 4, 3: 2, 5: 1 }; // games per playoff week once it is fully set

export const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*"
};

export async function getJson(url, ms = 20000) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---------- 1. ESPN (three mirrors) ----------
const MIRRORS = [
  { name: "ESPN", url: (st, wk) => `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${YEAR}&seasontype=${st}&week=${wk}`, events: j => j.events },
  { name: "ESPN web", url: (st, wk) => `https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${YEAR}&seasontype=${st}&week=${wk}`, events: j => j.events },
  { name: "ESPN cdn", url: (st, wk) => `https://cdn.espn.com/core/nfl/scoreboard?xhr=1&year=${YEAR}&seasontype=${st}&week=${wk}`, events: j => j.content?.sbData?.events }
];
let order = MIRRORS.map((_, i) => i); // whichever mirror last worked is tried first

function parseEvent(e, seasontype, week) {
  const comp = e.competitions[0];
  const home = comp.competitors.find(c => c.homeAway === "home");
  const away = comp.competitors.find(c => c.homeAway === "away");
  return {
    id: e.id,
    date: e.date,
    seasontype,
    week,
    home: home.team.abbreviation,
    away: away.team.abbreviation,
    homeScore: home.score != null ? Number(home.score) : null,
    awayScore: away.score != null ? Number(away.score) : null,
    neutral: comp.neutralSite === true,
    state: e.status?.type?.state || null,            // "pre" | "in" | "post"
    completed: e.status?.type?.completed === true,   // true for FINAL / FINAL_OT / FORFEIT
    final: e.status?.type?.completed === true,
    timeValid: comp.timeValid !== false,             // false = ESPN placeholder kickoff (TBD)
    shortDetail: e.status?.type?.shortDetail || null
  };
}

async function fetchWeek(seasontype, week, used) {
  const errors = [];
  for (const i of order) {
    const m = MIRRORS[i];
    try {
      const events = m.events(await getJson(m.url(seasontype, week)));
      if (!Array.isArray(events)) throw new Error("no events in reply");
      const games = events
        // a mirror must never hand back some other week's games
        .filter(e => (e.season?.type == null || e.season.type == seasontype) && (e.week?.number == null || e.week.number == week))
        .map(e => parseEvent(e, seasontype, week));
      if (seasontype === 2 && !games.length) throw new Error("empty week"); // every regular-season week has games
      if (order[0] !== i) order = [i, ...order.filter(x => x !== i)];
      used.add(m.name);
      return games;
    } catch (e) { errors.push(`${m.name} ${e.message}`); }
  }
  throw new Error(`st=${seasontype} wk=${week}: ${errors.join(", ")}`);
}

async function fetchEspn(prev, { full }) {
  const used = new Set();
  const cached = (st, wk) => (prev?.games || []).filter(g => g.seasontype === st && g.week === wk);
  // A week whose games are all final never changes again: reuse it instead of re-asking ESPN
  // (5-8 calls an hour instead of 22 — less traffic, less chance of being rate-limited).
  const done = (gs, n) => gs.length > 0 && (!n || gs.length === n) && gs.every(g => g.final);
  const games = [];
  for (let wk = 1; wk <= 18; wk++) {
    const c = cached(2, wk);
    games.push(...(!full && done(c) ? c : await fetchWeek(2, wk, used)));
  }
  for (const wk of [1, 2, 3, 5]) {
    const c = cached(3, wk);
    if (!full && done(c, PLAYOFF_GAMES[wk])) { games.push(...c); continue; }
    try { games.push(...await fetchWeek(3, wk, used)); }
    catch (e) {
      // A transient failure must not erase a playoff week we already had — reuse the cached copy.
      if (c.length) { console.warn(`playoff week ${wk} fetch failed, keeping cached copy:`, e.message); games.push(...c); }
    }
  }
  return { games, source: used.size ? [...used].join(" + ") : "ESPN (cached)" };
}

// ---------- 2. nflverse backup (GitHub, no key, no ESPN) ----------
const NFLVERSE = "https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv";
const NV_TEAM = { LA: "LAR", WAS: "WSH" };     // nflverse code -> ours (ESPN's)
const NV_WEEK = { WC: 1, DIV: 2, CON: 3, SB: 5 }; // nflverse playoff round -> ESPN playoff week

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// nflverse kickoffs are US Eastern wall-clock times: find the UTC instant that reads that way in New York.
function easternToIso(day, time) {
  const [y, m, d] = day.split("-").map(Number), [hh, mm] = time.split(":").map(Number);
  const est = Date.UTC(y, m - 1, d, hh + 5, mm);
  const nyHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(est));
  return new Date(nyHour === hh ? est : est - 3600e3).toISOString();
}

export async function fetchNflverse(prev) {
  const res = await fetch(NFLVERSE, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const [head, ...rows] = parseCsv(await res.text());
  const ix = Object.fromEntries(head.map((h, i) => [h, i]));
  for (const k of ["season", "game_type", "week", "gameday", "gametime", "home_team", "away_team", "home_score", "away_score", "espn"]) {
    if (ix[k] == null) throw new Error(`games.csv is missing column ${k}`);
  }
  const prevGames = prev?.games || [];
  const byId = new Map(prevGames.map(g => [String(g.id), g]));
  const now = Date.now();
  const games = [];
  for (const r of rows) {
    if (r[ix.season] !== String(YEAR)) continue;
    const type = r[ix.game_type];
    const seasontype = type === "REG" ? 2 : 3;
    const week = type === "REG" ? Number(r[ix.week]) : NV_WEEK[type];
    if (!week) continue;
    const home = NV_TEAM[r[ix.home_team]] || r[ix.home_team], away = NV_TEAM[r[ix.away_team]] || r[ix.away_team];
    const old = byId.get(r[ix.espn]) || prevGames.find(g => g.seasontype === seasontype && g.week === week && g.home === home && g.away === away);
    if (old?.final) { games.push(old); continue; } // never second-guess a final we already have
    const final = r[ix.home_score] !== "" && r[ix.away_score] !== "";
    const time = r[ix.gametime];
    let date = time ? easternToIso(r[ix.gameday], time) : old?.date || easternToIso(r[ix.gameday], "13:00");
    if (old && new Date(old.date).getTime() === new Date(date).getTime()) date = old.date;
    const started = new Date(date).getTime() <= now;
    const canceled = old?.state === "post"; // ESPN already called it off
    games.push({
      id: r[ix.espn] || old?.id || r[ix.game_id],
      date,
      seasontype,
      week,
      home,
      away,
      // nflverse has no live scores: keep ESPN's last in-game score until the final lands
      homeScore: final ? Number(r[ix.home_score]) : old?.state === "in" ? old.homeScore : null,
      awayScore: final ? Number(r[ix.away_score]) : old?.state === "in" ? old.awayScore : null,
      neutral: r[ix.location] === "Neutral",
      state: final || canceled ? "post" : started ? "in" : "pre",
      completed: final,
      final,
      timeValid: !!time,
      shortDetail: final ? (r[ix.overtime] === "1" ? "Final/OT" : "Final") : canceled ? old.shortDetail : started ? "Awaiting final" : null
    });
  }
  return { games, source: "nflverse backup" };
}

// ---------- combined ----------
export async function fetchSchedule(prev = null, { full = false } = {}) {
  const known = new Set(Object.keys(TEAMS));
  const prevComplete = (prev?.games || []).filter(g => g.seasontype === 2).length === 272;
  // A source only counts if it hands back the whole regular season; otherwise move on to the next one.
  const vet = ({ games, source }) => {
    const unknown = games.filter(g => !known.has(g.home) || !known.has(g.away));
    if (unknown.some(g => g.seasontype === 2)) console.warn(`${source}: unknown team abbreviations`, unknown.map(g => `${g.away}@${g.home}`));
    const regular = games.filter(g => g.seasontype === 2 && known.has(g.home) && known.has(g.away)).length;
    if (regular !== 272) {
      const msg = `${source} gave ${regular} of 272 regular-season games`;
      if (prevComplete) throw new Error(msg);
      console.warn(msg);
    }
    return { games: games.filter(g => known.has(g.home) && known.has(g.away)), source };
  };
  try {
    return { ...vet(await fetchEspn(prev, { full })), espnError: null };
  } catch (e) {
    console.warn("ESPN scoreboard failed, falling back to nflverse:", e.message);
    try { return { ...vet(await fetchNflverse(prev)), espnError: e.message }; }
    catch (e2) { throw new Error(`ESPN failed (${e.message}) and the nflverse backup failed (${e2.message}) — keeping the last good scores`); }
  }
}

export async function fetchAndCache({ full = false } = {}) {
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(path.join(DATA_DIR, `schedule-${YEAR}.json`), "utf8")); } catch {}
  const { games, source, espnError } = await fetchSchedule(prev, { full });
  const out = { fetchedAt: new Date().toISOString(), year: YEAR, source, espnError, games };
  fs.writeFileSync(path.join(DATA_DIR, `schedule-${YEAR}.json`), JSON.stringify(out, null, 1));
  return out;
}

// Backup for the standings feed: rebuild each team's record from the schedule's finals
// (seeds and division records stay as ESPN last reported them).
export function recordsFromSchedule(games, prevStandings) {
  const teams = {};
  for (const t of Object.keys(TEAMS)) teams[t] = { ...(prevStandings?.teams?.[t] || {}), wins: 0, losses: 0, ties: 0, pf: 0, pa: 0, diff: 0, streak: null };
  const finals = games.filter(g => g.seasontype === 2 && g.final).sort((a, b) => new Date(a.date) - new Date(b.date));
  const run = {};
  for (const g of finals) {
    for (const [t, us, them] of [[g.home, g.homeScore, g.awayScore], [g.away, g.awayScore, g.homeScore]]) {
      const r = teams[t]; if (!r) continue;
      const res = us > them ? "W" : us < them ? "L" : "T";
      r[{ W: "wins", L: "losses", T: "ties" }[res]]++;
      r.pf += us; r.pa += them; r.diff = r.pf - r.pa;
      run[t] = run[t]?.res === res ? { res, n: run[t].n + 1 } : { res, n: 1 };
      r.streak = `${run[t].res}${run[t].n}`;
    }
  }
  return { fetchedAt: new Date().toISOString(), source: "rebuilt from scores", teams };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  const run = mode === "--backup"
    ? fetchNflverse(null).then(r => ({ ...r, fetchedAt: "(dry run, not saved)" }))
    : fetchAndCache({ full: mode === "--full" });
  run.then(o => {
    const finals = o.games.filter(g => g.final).length;
    console.log(`${o.games.length} games (${finals} final) via ${o.source}${mode === "--backup" ? " — dry run, not saved" : ` to data/schedule-${YEAR}.json`}`);
  }).catch(e => { console.error("Sync failed:", e.message); process.exitCode = 1; });
}
