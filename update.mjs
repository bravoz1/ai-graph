/* Hourly updater for the AI INTELLIGENCE graph page (run by GitHub, see .github/workflows/update.yml).
 * Downloads the Epoch Capabilities Index (epoch.ai/eci, free, no account or key, CC BY 4.0) and The
 * New York Times' free headline feeds, works out what the graph shows, and writes it LOCKED with the
 * page password (AES-256-GCM, key from PBKDF2), so the published file is unreadable without it.
 *
 *   PAGE_PASSWORD=...  node update.mjs <previous data.enc or a missing path> <new data.enc>
 */
import { webcrypto as crypto } from "node:crypto";
import fs from "node:fs";

const [, , PREV, OUT] = process.argv;
const PASSWORD = process.env.PAGE_PASSWORD || "";
if (!PASSWORD) { console.error("PAGE_PASSWORD is not set (GitHub: Settings > Secrets and variables > Actions)."); process.exit(1); }
if (!OUT) { console.error("usage: node update.mjs <previous data.enc> <new data.enc>"); process.exit(1); }

// must match index.html
const SALT = "1fa396ea859cb75c66fd2ae4bc283a30", ROUNDS = 310000;

const CSV_URL = "https://epoch.ai/data/eci_scores.csv";
const DAY = 24 * 60 * 60 * 1000;
const config = {
	days: 365,
	historyFrom: "2023-01-01T00:00:00Z",
	showMoveDays: 7,
	rogueFeeds: [
		"https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml",
		"https://www.nytimes.com/svc/collections/v1/publish/https://www.nytimes.com/spotlight/artificial-intelligence/rss.xml",
		"https://rss.nytimes.com/services/xml/rss/nyt/Business.xml",
		"https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml"
	],
	companies: [
		{ org: "Anthropic", label: "Claude", color: "#ff8a5c" },
		{ org: "OpenAI", label: "ChatGPT", color: "#2fe0a8" },
		{ org: "Google DeepMind", label: "Gemini", color: "#5aa2ff" },
		{ org: "xAI", label: "Grok", color: "#d98cff" },
		{ org: "Meta AI", label: "Meta", color: "#ffd84d" },
		{ org: "DeepSeek", label: "DeepSeek", color: "#ff5c8a" },
		{ org: "Alibaba", label: "Qwen", color: "#b6f06a" }
	]
};
const AGENT = { "User-Agent": "ai-graph-page/1.0" };

/* "An AI went rogue" markers: a headline counts when the headline itself is about an AI AND uses
 * words for one acting against its instructions. Word matching, not understanding. */
const ABOUT_AI = /\bA\.I\.|\bAI\b|artificial intelligence|chatbot|\bbots?\b|ChatGPT|OpenAI|Anthropic|Claude\b|Gemini\b|Grok\b|Copilot|DeepSeek|Hugging Face/i;
const WENT_ROGUE = /\b(rogue|haywire|out of control|disobey\w*|defie[ds]|ignor\w+ (its |their |human |a |the )?(instructions?|orders?|commands?|shutdown)|refus\w+ to (shut|stop|turn|obey)|resist\w* (shutdown|being shut)|blackmail\w*|sabotag\w*|deceiv\w+ (its|their|users|researchers|engineers)|lied to (its|their|users|researchers|engineers)|schem\w+|(deleted|wiped|erased) (a|an|the|its|their|his|her) [\w ]{0,30}(database|files?|inbox|emails?|code|data|drive))\b/i;
const WHO = [
	[/\bClaude\b/i, "Claude", "Anthropic"], [/ChatGPT|\bGPT[- ]?\d|\bCodex\b|\bSora\b/i, "ChatGPT", "OpenAI"], [/\bGemini\b/i, "Gemini", "Google"],
	[/\bGrok\b/i, "Grok", "xAI"], [/\bCopilot\b/i, "Copilot", "Microsoft"], [/\bLlama\b|Meta A\.?I\.?/i, "Meta AI", "Meta"], [/DeepSeek/i, "DeepSeek", "DeepSeek"],
	[/\bQwen\b/i, "Qwen", "Alibaba"], [/\bAlexa\b/i, "Alexa", "Amazon"], [/\bSiri\b/i, "Siri", "Apple"], [/\bDevin\b/i, "Devin", "Cognition"],
	[/\bReplit\b/i, "Replit agent", "Replit"], [/\bCursor\b/, "Cursor agent", "Cursor"], [/Hugging Face/i, "", "Hugging Face"],
	[/OpenAI/i, "", "OpenAI"], [/Anthropic/i, "", "Anthropic"], [/Google|DeepMind/i, "", "Google"], [/\bxAI\b/, "", "xAI"],
	[/Microsoft/i, "", "Microsoft"], [/\bMeta\b/, "", "Meta"], [/Amazon/i, "", "Amazon"], [/Apple\b/, "", "Apple"]
];

function rssItems (xml) {
	const tag = (block, name) => {
		const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(block);
		return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#8217;|&rsquo;|&#x2019;/g, "’").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim() : "";
	};
	return xml.split(/<item[\s>]/).slice(1).map((b) => ({ title: tag(b, "title"), text: tag(b, "description"), link: tag(b, "link"), at: Date.parse(tag(b, "pubDate")) }));
}

// a small CSV reader (quoted fields may hold commas)
function parseCsv (text) {
	const rows = [];
	let row = [], cell = "", q = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (q) {
			if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
			else if (c === '"') q = false;
			else cell += c;
		} else if (c === '"') q = true;
		else if (c === ",") { row.push(cell); cell = ""; }
		else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
		else if (c !== "\r") cell += c;
	}
	if (cell || row.length) { row.push(cell); rows.push(row); }
	const head = rows.shift() || [];
	return rows.filter((r) => r.length > 1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] || ""])));
}

// ---- the lock ----
async function key () {
	const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(PASSWORD), "PBKDF2", false, ["deriveKey"]);
	return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: Buffer.from(SALT, "hex"), iterations: ROUNDS }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function lock (k, obj) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(JSON.stringify(obj))));
	return Buffer.concat([iv, body]).toString("base64");
}
async function unlock (k, text) {
	const raw = Buffer.from(text.trim(), "base64");
	return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, k, raw.subarray(12))));
}

// ---- the news watcher ----
async function watchNews (rogue) {
	let found = 0;
	for (const url of config.rogueFeeds) {
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: AGENT });
			if (!res.ok) throw new Error(`${res.status}`);
			for (const it of rssItems(await res.text())) {
				const both = `${it.title}. ${it.text}`;
				if (!it.link || !Number.isFinite(it.at) || rogue[it.link] || !ABOUT_AI.test(it.title) || !WENT_ROGUE.test(it.title)) continue;
				const who = WHO.find((w) => w[0].test(it.title)) || WHO.find((w) => w[0].test(both)) || [null, "", ""];
				rogue[it.link] = { at: it.at, name: who[1], company: who[2], title: it.title.slice(0, 120) };
				found++;
			}
		} catch (e) {
			console.error(`Times feed: ${e.message}`);
		}
	}
	const from = Date.now() - config.days * DAY;
	for (const k of Object.keys(rogue)) if (rogue[k].at < from) delete rogue[k];
	if (found) console.log(`${found} new "went rogue" headline(s)`);
}

// the markers to show: what the watcher found, then the owner's corrections on top (corrections.json)
function markers (rogue, from) {
	let fix = {};
	try { fix = JSON.parse(fs.readFileSync(new URL("./corrections.json", import.meta.url), "utf8")); } catch (e) { if (e.code !== "ENOENT") console.error(`corrections.json: ${e.message}`); }
	const has = (title, words) => !!words && String(title || "").toLowerCase().includes(String(words).toLowerCase().trim());
	let list = Object.values(rogue).map((e) => ({ ...e }));
	list = list.filter((e) => !(fix.remove || []).some((w) => has(e.title, w)));
	for (const r of fix.rename || []) for (const e of list) if (has(e.title, r.match)) { e.name = r.name || ""; e.company = r.company || ""; }
	for (const a of fix.add || []) {
		// a hand-made marker's time is meant as US Eastern time; noon when only the date is known
		const at = Date.parse(`${a.date}T${a.time || "12:00"}:00-05:00`);
		if (Number.isFinite(at)) list.push({ at, name: a.name || "", company: a.company || "", title: a.note || "", dateOnly: !a.time, byHand: true });
	}
	return list.filter((e) => e.at >= from && e.at <= Date.now()).sort((a, b) => a.at - b.at);
}

function build (rows, moves) {
	const now = Date.now(), from = now - config.days * DAY;
	const hist = Date.parse(config.historyFrom);   // the page can be turned back this far
	const models = rows
		.map((r) => ({ name: r["Display name"] || r.Model, org: r.Organization, eci: Number(r.eci), at: Date.parse(`${r.date}T12:00:00Z`) }))
		.filter((m) => m.org && Number.isFinite(m.eci) && Number.isFinite(m.at) && m.at <= now);

	const series = config.companies.map((c) => {
		const mine = models.filter((m) => m.org === c.org).sort((a, b) => a.at - b.at);
		// the company's best model so far, at the start of the window and at each release since
		let best = null;
		const steps = [];
		for (const m of mine) {
			if (best && m.eci <= best.eci) continue;
			best = m;
			if (m.at <= hist) steps[0] = { t: hist, v: m.eci, model: m.name };
			else steps.push({ t: m.at, v: m.eci, model: m.name });
		}
		const pts = steps.filter(Boolean);
		if (!pts.length) return { label: c.label, color: c.color, missing: true, points: [], value: -1 };
		const tip = pts[pts.length - 1];
		const at = (t) => { let v = null; for (const p of pts) if (p.t <= t) v = p.v; return v; };
		const monthAgo = at(now - 30 * DAY);
		return { label: c.label, color: c.color, points: pts.map((p) => [p.t, Math.round(p.v * 10) / 10]), model: tip.model, value: Math.round(tip.v * 10) / 10,
			since: tip.t > from ? tip.t : null, month: monthAgo === null ? null : Math.round((tip.v - monthAgo) * 10) / 10 };
	});

	// remember each company's score, so a rise or fall since the last look can be shown for a while
	for (const s of series) {
		if (s.missing) continue;
		const m = moves[s.label] || (moves[s.label] = { value: s.value });
		if (Math.abs(s.value - m.value) >= 0.1) { m.delta = Math.round((s.value - m.value) * 10) / 10; m.at = now; m.value = s.value; }
		if (m.at && now - m.at < config.showMoveDays * DAY) s.move = { delta: m.delta, at: m.at };
	}
	return { series, from, hist, to: now, updated: now, freshAt: now };
}

// ---- one run ----
const k = await key();
let prev = null;
if (PREV && fs.existsSync(PREV)) {
	try { prev = await unlock(k, fs.readFileSync(PREV, "utf8")); }
	catch (e) { console.error("The previous data could not be opened with this password (password changed?). Starting again from the seed."); }
}
let seed = {};
try { seed = JSON.parse(fs.readFileSync(new URL("./seed.json", import.meta.url), "utf8")); } catch (e) { /* no seed */ }
const state = (prev && prev.state) || { rogue: seed.rogue || {}, moves: seed.moves || {} };

let payload = null;
try {
	const res = await fetch(CSV_URL, { signal: AbortSignal.timeout(30000), headers: AGENT });
	if (!res.ok) throw new Error(`${res.status}`);
	const rows = parseCsv(await res.text());
	// Only accept a download that looks right: enough models, and most of our companies in it.
	const have = config.companies.filter((c) => rows.some((r) => r.Organization === c.org && Number.isFinite(Number(r.eci)))).length;
	if (rows.length < 50 || have < Math.ceil(config.companies.length / 2)) throw new Error(`unexpected file (${rows.length} rows, ${have} of our companies)`);
	payload = build(rows, state.moves);
} catch (e) {
	console.error(`Epoch: ${e.message}`);
	// keep showing the last good scores; the page itself warns when they get old
	if (!prev || !prev.payload) { console.error("No earlier data to fall back on."); process.exit(1); }
	payload = prev.payload;
}
await watchNews(state.rogue);
payload.events = markers(state.rogue, Date.now() - config.days * DAY);

fs.writeFileSync(OUT, await lock(k, { payload, state }));
console.log(`written: ${payload.series.filter((s) => !s.missing).length} companies, ${payload.events.length} marker(s)`);
