import type { ParsedTaskDraft, ParserMember, ParserProject } from "@/lib/voice-task-parser";

/**
 * Optional LLM refinement for the new-task parser. Off unless VOICE_TASK_LLM_API_KEY is set.
 * Uses any OpenAI-compatible /chat/completions endpoint. The model only suggests a title and
 * name/date hints; every hint is validated against real members/projects, and any failure falls
 * back to the deterministic parser result untouched.
 */

const DEFAULT_URL = "https://api.openai.com/v1/chat/completions";
const DEFAULT_MODEL = "gpt-4o-mini";

export function isVoiceTaskLlmConfigured(): boolean {
  return !!process.env.VOICE_TASK_LLM_API_KEY;
}

type Hints = { title?: unknown; assignee?: unknown; dueDate?: unknown; project?: unknown };

export async function refineWithLlm(
  raw: string,
  base: ParsedTaskDraft,
  ctx: { todayIst: string; members: ParserMember[]; projects: ParserProject[] }
): Promise<ParsedTaskDraft> {
  const key = process.env.VOICE_TASK_LLM_API_KEY;
  if (!key) return base;
  try {
    const res = await fetch(process.env.VOICE_TASK_LLM_API_URL?.trim() || DEFAULT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: process.env.VOICE_TASK_LLM_MODEL?.trim() || DEFAULT_MODEL,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              `Extract a task from a Hinglish/English message. Today (IST) is ${ctx.todayIst}. ` +
              `Reply with JSON {"title": string, "assignee": string|null, "dueDate": "YYYY-MM-DD"|null, "project": string|null}. ` +
              `The title is short imperative English/Hinglish without assignee or date words. ` +
              `assignee must be one of: ${JSON.stringify(ctx.members.map((m) => m.name).slice(0, 100))} or null. ` +
              `project must be one of: ${JSON.stringify(ctx.projects.map((p) => p.name).slice(0, 100))} or null.`,
          },
          { role: "user", content: raw.slice(0, 1000) },
        ],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return base;
    const data = (await res.json().catch(() => null)) as { choices?: Array<{ message?: { content?: string } }> } | null;
    const hints = JSON.parse(data?.choices?.[0]?.message?.content ?? "{}") as Hints;
    return mergeHints(base, hints, ctx);
  } catch {
    return base;
  }
}

export function mergeHints(
  base: ParsedTaskDraft,
  hints: Hints,
  ctx: { members: ParserMember[]; projects: ParserProject[] }
): ParsedTaskDraft {
  const out = { ...base };
  if (typeof hints.title === "string" && hints.title.trim().length >= 2 && hints.title.length <= 200) {
    out.title = hints.title.trim();
  }
  if (!out.assigneeId && !out.assignSelf && typeof hints.assignee === "string") {
    const hit = ctx.members.find((m) => m.name.toLowerCase() === (hints.assignee as string).toLowerCase());
    if (hit) {
      out.assigneeId = hit.id;
      out.assigneeName = hit.name;
      out.ambiguousAssignee = null;
    }
  }
  if (!out.dueDate && typeof hints.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(hints.dueDate)) {
    const d = new Date(`${hints.dueDate}T00:00:00Z`);
    if (!Number.isNaN(d.getTime()) && d.toISOString().startsWith(hints.dueDate)) out.dueDate = hints.dueDate;
  }
  if (!out.projectId && typeof hints.project === "string") {
    const hit = ctx.projects.find((p) => p.name.toLowerCase() === (hints.project as string).toLowerCase());
    if (hit) {
      out.projectId = hit.id;
      out.projectName = hit.name;
    }
  }
  return out;
}
