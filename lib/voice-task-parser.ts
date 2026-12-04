/**
 * Deterministic Hinglish/English parser for "new task" messages typed or spoken to the Telegram bot:
 *   "Rahul ko kal tak login bug fix karna hai"  ->  title "Login bug fix", assignee Rahul, due tomorrow (IST)
 * Pure: no I/O. Names are only accepted when they match a known member / project, so ordinary words
 * can never become an assignee.
 */

export type ParserMember = { id: string; name: string };
export type ParserProject = { id: string; name: string; workspaceId: string };

export type ParsedTaskDraft = {
  title: string;
  /** YYYY-MM-DD calendar day in IST (stored as midnight UTC, like every other date-only due date). */
  dueDate: string | null;
  priority: "HIGH" | "MEDIUM";
  assigneeId: string | null;
  assigneeName: string | null;
  /** First names that matched more than one member (we refuse to guess). */
  ambiguousAssignee: string | null;
  /** True when "mujhe / me ko" was said. */
  assignSelf: boolean;
  projectId: string | null;
  projectName: string | null;
};

export const MAX_TASK_TITLE_LENGTH = 200;
const IST_OFFSET_MS = 330 * 60_000;

// Whisper sometimes answers in Devanagari; map the few keywords the parser relies on.
const DEVANAGARI: Array<[RegExp, string]> = [
  [/परसों/g, "parson"], [/कल/g, "kal"], [/आज/g, "aaj"], [/को/g, "ko"], [/तक/g, "tak"],
  [/करना है/g, "karna hai"], [/करनी है/g, "karni hai"], [/करो/g, "karo"], [/में/g, "mein"],
  [/सोमवार/g, "monday"], [/मंगलवार/g, "tuesday"], [/बुधवार/g, "wednesday"], [/गुरुवार/g, "thursday"],
  [/शुक्रवार/g, "friday"], [/शनिवार/g, "saturday"], [/रविवार/g, "sunday"],
];

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0, ravivar: 0, itwar: 0, monday: 1, mon: 1, somvar: 1, somwar: 1,
  tuesday: 2, tue: 2, tues: 2, mangalvar: 2, mangalwar: 2, wednesday: 3, wed: 3, budhvar: 3, budhwar: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, guruvar: 4, guruwar: 4, veervar: 4, brihaspativar: 4,
  friday: 5, fri: 5, shukravar: 5, shukrawar: 5, saturday: 6, sat: 6, shanivar: 6, shaniwar: 6,
};
const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9,
  nov: 10, november: 10, dec: 11, december: 11,
};

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const pad = (n: number) => String(n).padStart(2, "0");

/** Today's calendar day in IST as a UTC-midnight Date (arithmetic on it uses getUTC*). */
export function istToday(now: Date): Date {
  const s = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()));
}

function fmt(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86_400_000);
}
function validYmd(y: number, m: number, d: number): Date | null {
  const dt = new Date(Date.UTC(y, m, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d ? dt : null;
}

/** Next date on/after `from` for month/day: this year, or next year if already past. */
function monthDay(today: Date, m: number, d: number): Date | null {
  const y = today.getUTCFullYear();
  const thisYear = validYmd(y, m, d);
  if (thisYear && thisYear.getTime() >= today.getTime()) return thisYear;
  return validYmd(y + 1, m, d);
}

type DueMatch = { date: Date; start: number; end: number };

/** Find the first due-date phrase. Returns the date plus the span to remove from the title. */
export function findDueDate(text: string, now: Date): DueMatch | null {
  const today = istToday(now);
  const tryRe = (re: RegExp, fn: (m: RegExpMatchArray) => Date | null): DueMatch | null => {
    const m = re.exec(text);
    if (!m || m.index === undefined) return null;
    const date = fn(m);
    return date ? { date, start: m.index, end: m.index + m[0].length } : null;
  };
  const TAIL = String.raw`(?:\s+(?:tak|se pehle|ko|by|ke andar))?`;
  const monthNames = Object.keys(MONTHS).join("|");
  const dayNames = Object.keys(WEEKDAYS).join("|");

  return (
    tryRe(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/, (m) => validYmd(+m[1], +m[2] - 1, +m[3])) ||
    tryRe(new RegExp(String.raw`\b(?:(?:by|on|before|till|until)\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(${monthNames})\b${TAIL}`, "i"), (m) =>
      monthDay(today, MONTHS[m[2].toLowerCase()], +m[1])) ||
    tryRe(new RegExp(String.raw`\b(?:(?:by|on|before|till|until)\s+)?(${monthNames})\s+(\d{1,2})(?:st|nd|rd|th)?\b${TAIL}`, "i"), (m) =>
      monthDay(today, MONTHS[m[1].toLowerCase()], +m[2])) ||
    tryRe(/\b(\d{1,2})[/-](\d{1,2})\b(?:[/-]\d{2,4})?/, (m) => monthDay(today, +m[2] - 1, +m[1])) ||
    tryRe(new RegExp(String.raw`\b(?:in\s+)?(\d{1,3})\s*(?:days?|din)(?:\s+(?:mein|me|baad|later))?\b${TAIL}`, "i"), (m) => addDays(today, Math.min(+m[1], 365))) ||
    tryRe(new RegExp(String.raw`\b(?:agle|next|is)\s+(${dayNames})\b${TAIL}`, "i"), (m) => nextWeekday(today, WEEKDAYS[m[1].toLowerCase()], m[0].toLowerCase().startsWith("is") ? 0 : 1)) ||
    tryRe(new RegExp(String.raw`\b(?:(?:by|on|before)\s+)?(${dayNames})\b${TAIL}`, "i"), (m) => nextWeekday(today, WEEKDAYS[m[1].toLowerCase()], 1)) ||
    tryRe(new RegExp(String.raw`\b(?:agle hafte|agle week|next week)\b${TAIL}`, "i"), () => nextWeekday(today, 1, 1)) ||
    tryRe(new RegExp(String.raw`\b(?:day after tomorrow|parson|parsoon)\b${TAIL}`, "i"), () => addDays(today, 2)) ||
    tryRe(new RegExp(String.raw`\b(?:tomorrow|tmrw|tommorow|kal)\b${TAIL}`, "i"), () => addDays(today, 1)) ||
    tryRe(new RegExp(String.raw`\b(?:today|tonight|aaj|aj|eod|end of day)\b${TAIL}`, "i"), () => today)
  );
}

/** Next `weekday` strictly after today (minStep=1) or on/after today (minStep=0). */
function nextWeekday(today: Date, weekday: number, minStep: 0 | 1): Date {
  let diff = (weekday - today.getUTCDay() + 7) % 7;
  if (diff < minStep) diff += 7;
  return addDays(today, diff);
}

function cut(text: string, start: number, end: number): string {
  return `${text.slice(0, start)} ${text.slice(end)}`.replace(/\s+/g, " ").trim();
}

function matchProject(text: string, projects: ParserProject[]): { project: ParserProject; rest: string } | null {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Longest names first so "Website Redesign" wins over "Website".
  const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
  for (const project of sorted) {
    const name = esc(project.name.trim()).replace(/\s+/g, "\\s+");
    if (!name) continue;
    const patterns = [
      new RegExp(`#${name}\\b`, "i"),
      new RegExp(`\\b(?:in|inside|under|project)\\s+${name}(?:\\s+project)?\\b(?:\\s+(?:mein|me|mai))?`, "i"),
      new RegExp(`\\b${name}\\s+(?:project\\s+)?(?:mein|me|mai|ke liye|ka|ki|project)\\b`, "i"),
    ];
    for (const re of patterns) {
      const m = re.exec(text);
      if (m && m.index !== undefined) return { project, rest: cut(text, m.index, m.index + m[0].length) };
    }
  }
  return null;
}

type MemberLookup =
  | { kind: "one"; member: ParserMember }
  | { kind: "ambiguous"; label: string }
  | null;

function lookupMember(candidate: string, members: ParserMember[]): MemberLookup {
  const c = norm(candidate);
  if (!c) return null;
  const full = members.filter((m) => norm(m.name) === c);
  if (full.length === 1) return { kind: "one", member: full[0] };
  if (full.length > 1) return { kind: "ambiguous", label: candidate.trim() };
  const first = members.filter((m) => norm(m.name).split(" ")[0] === c);
  if (first.length === 1) return { kind: "one", member: first[0] };
  if (first.length > 1) return { kind: "ambiguous", label: candidate.trim() };
  return null;
}

const SELF_WORDS = /^(?:mujh|mujhe|mujhko|muje|mjhe|mereko|mere|me|main|apne|myself|i)$/i;

type AssigneeResult = {
  rest: string;
  member: ParserMember | null;
  ambiguous: string | null;
  self: boolean;
};

function extractAssignee(text: string, members: ParserMember[]): AssigneeResult {
  const none: AssigneeResult = { rest: text, member: null, ambiguous: null, self: false };
  const W = String.raw`[\p{L}][\p{L}.'-]*`;
  const attempts: Array<{ re: RegExp; whole?: boolean }> = [
    { re: new RegExp(String.raw`\bask\s+(${W}(?:\s+${W})?)\s+to\b`, "iu"), whole: true },
    { re: new RegExp(String.raw`\bassign(?:ed)?(?:\s+(?:this|it|task))?\s+to\s+(${W}(?:\s+${W})?)`, "iu"), whole: true },
    { re: new RegExp(String.raw`\bto\s+(${W}(?:\s+${W})?)`, "iu"), whole: true },
    { re: new RegExp(String.raw`(${W}(?:\s+${W})?)\s+ko\b`, "iu") },
    { re: new RegExp(String.raw`^(${W}(?:\s+${W})?)\s*:`, "iu") },
    { re: new RegExp(String.raw`\b(?:for|assign to)\s+(${W}(?:\s+${W})?)\b`, "iu") },
  ];
  for (const { re, whole } of attempts) {
    const m = re.exec(text);
    if (!m || m.index === undefined) continue;
    const words = m[1].trim().split(/\s+/);
    // Try the full capture, then just the last word (for "Please Rahul ko ..."), then the first word.
    const options = words.length > 1 ? (whole ? [words.join(" "), words[0]] : [words.join(" "), words[words.length - 1], words[0]]) : [words[0]];
    const capStart = m.index + Math.max(0, m[0].indexOf(m[1]));
    for (const option of options) {
      // Span to remove: whole phrase ("ask X to", "to X") or just the name (+ "ko").
      const optStart = capStart + Math.max(0, m[1].toLowerCase().lastIndexOf(option.toLowerCase()));
      const isFull = option === words.join(" ");
      const end = isFull || !whole ? m.index + m[0].length : optStart + option.length;
      const removeStart = whole ? m.index : optStart;
      if (SELF_WORDS.test(option)) return { ...none, rest: cut(text, removeStart, end), self: true };
      const hit = lookupMember(option, members);
      if (!hit) continue;
      const rest = cut(text, removeStart, end);
      return hit.kind === "one"
        ? { rest, member: hit.member, ambiguous: null, self: false }
        : { rest, member: null, ambiguous: hit.label, self: false };
    }
  }
  return none;
}

const LEADING_NOISE =
  /^(?:(?:please|pls|plz|hey|hi|bot|taskflow|assign)\b[\s,.:]*|(?:add|create|make|new|naya|nayi)\s+(?:a\s+)?(?:new\s+)?task\b[\s,.:-]*|task\s*[:\-]\s*|remind me to\b\s*|reminder\b[\s:,-]*|mujhe\b\s*|to\b\s+)+/i;
const TRAILING_NOISE =
  /(?:[\s,.]+(?:karna|karni|karne|karo|kar do|kardo|kar dena|krna|krni|karwana|karna padega|karna hoga)(?:\s+(?:hai|h|he|hoga|chahiye))?|[\s,.]+(?:hai|h|he|please|pls|plz|tak|by|ko|ka|ki|ke liye))+[\s.!]*$/i;

function cleanTitle(raw: string): string {
  let t = raw.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) {
    const before = t;
    t = t.replace(LEADING_NOISE, "").replace(TRAILING_NOISE, "").replace(/^[\s,.:;-]+|[\s,;:-]+$/g, "").trim();
    if (t === before) break;
  }
  t = t.replace(/[.!]+$/, "").trim();
  if (t.length > MAX_TASK_TITLE_LENGTH) t = `${t.slice(0, MAX_TASK_TITLE_LENGTH - 1).trimEnd()}…`;
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
}

export function normalizeSpokenText(raw: string): string {
  let t = raw ?? "";
  for (const [re, rep] of DEVANAGARI) t = t.replace(re, ` ${rep} `);
  return t.replace(/\s+/g, " ").trim();
}

/** Explicit triggers that mark a message as a new task: "/task ...", "task: ...", "add task ...", "naya task ...". */
export function extractNewTaskTrigger(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  const m = text.match(/^(?:\/(?:task|new|add)(?:@\w+)?|(?:add|create|new|naya|nayi)\s+task|task\s*[:\-])\s*([\s\S]*)$/i);
  return m ? m[1].trim() : null;
}

export function parseTaskDraft(
  raw: string,
  opts: { now: Date; members: ParserMember[]; projects?: ParserProject[] }
): ParsedTaskDraft | { error: string } {
  let text = normalizeSpokenText(raw);
  if (!text) return { error: "I couldn't find any text." };

  let projectId: string | null = null;
  let projectName: string | null = null;
  const proj = matchProject(text, opts.projects ?? []);
  if (proj) {
    projectId = proj.project.id;
    projectName = proj.project.name;
    text = proj.rest;
  }

  // Assignee first, so a person called "May" / "Sunny" is not read as a date.
  const who = extractAssignee(text, opts.members);
  text = who.rest;
  if (!who.member && !who.ambiguous && /^(?:(?:please|pls)\s+)?(?:mujhe|remind me to)\b/i.test(text)) who.self = true;

  let dueDate: string | null = null;
  const due = findDueDate(text, opts.now);
  if (due) {
    dueDate = fmt(due.date);
    text = cut(text, due.start, due.end);
  }

  let priority: "HIGH" | "MEDIUM" = "MEDIUM";
  const urgent = /\b(?:urgent|urgently|asap|zaroori|zaruri|jaruri|important)\b/i;
  if (urgent.test(text)) {
    priority = "HIGH";
    text = text.replace(new RegExp(urgent.source, "gi"), " ").replace(/\s+/g, " ").trim();
  }

  const title = cleanTitle(text);
  if (!title) return { error: "I couldn't work out the task title. Try: “Rahul ko kal tak login bug fix karna hai”." };

  return {
    title,
    dueDate,
    priority,
    assigneeId: who.member?.id ?? null,
    assigneeName: who.member?.name ?? null,
    ambiguousAssignee: who.ambiguous,
    assignSelf: who.self,
    projectId,
    projectName,
  };
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Sat, 5 Dec" (deterministic, independent of the server's ICU/locale). */
export function formatDueLabel(ymd: string | null): string {
  if (!ymd) return "no due date";
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${DAY_LABELS[dt.getUTCDay()]}, ${d} ${MONTH_LABELS[m - 1]}`;
}
