import { prisma } from "@/lib/prisma";
import { logTaskActivity } from "@/lib/activity";
import { recordAudit } from "@/lib/audit";
import { broadcastTaskEvent } from "@/lib/realtime";
import { runAutomationsForTrigger } from "@/lib/automations";
import { placementForNewTask } from "@/lib/projects";
import { syncTaskAssignees } from "@/lib/task-assignees";
import { followTask } from "@/lib/task-followers";
import { visibleProjectWhere, visibleTaskWhere } from "@/lib/visible-records";
import { canEditWorkspaceTasks, getWorkspaceMembership } from "@/lib/workspace";
import {
  answerTelegramCallback,
  clearTelegramButtons,
  downloadTelegramFile,
  sendTelegramMessage,
} from "@/lib/telegram";
import { isVoiceSttConfigured, transcribeAudio } from "@/lib/voice-stt";
import { isVoiceTaskLlmConfigured, refineWithLlm } from "@/lib/voice-task-llm";
import {
  formatDueLabel,
  istToday,
  parseTaskDraft,
  type ParsedTaskDraft,
  type ParserMember,
  type ParserProject,
} from "@/lib/voice-task-parser";

/**
 * Telegram "voice note / text -> task" with a Confirm step. Nothing is created until the user taps
 * Confirm; permissions are re-checked at that moment exactly like POST /api/tasks.
 */

export const DRAFT_TTL_MS = 30 * 60_000;
export const DEFAULT_DAILY_DRAFT_LIMIT = 20;
export const MAX_VOICE_SECONDS = 120;

export type TelegramVoice = { file_id: string; duration?: number; mime_type?: string; file_size?: number };

export const VOICE_TASK_HELP = [
  "Create a task by text or voice note:",
  "• Rahul ko kal tak login bug fix karna hai",
  "• /task Prepare invoice by friday",
  "I'll show a preview with Confirm / Edit / Cancel. Nothing is created until you tap Confirm.",
].join("\n");

export function isVoiceTasksFlagOn(): boolean {
  const v = process.env.TELEGRAM_VOICE_TASKS_ENABLED?.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export function dailyDraftLimit(): number {
  const n = Number(process.env.TELEGRAM_VOICE_DAILY_LIMIT);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 500) : DEFAULT_DAILY_DRAFT_LIMIT;
}

export type CallbackAction = { action: "confirm" | "edit" | "cancel"; draftId: string };

export function buildCallbackData(action: CallbackAction["action"], draftId: string): string {
  return `tv:${action === "confirm" ? "c" : action === "edit" ? "e" : "x"}:${draftId}`;
}

export function parseCallbackData(data: string | undefined): CallbackAction | null {
  const m = (data ?? "").match(/^tv:([cex]):([A-Za-z0-9_-]{8,40})$/);
  if (!m) return null;
  return { action: m[1] === "c" ? "confirm" : m[1] === "e" ? "edit" : "cancel", draftId: m[2] };
}

export function draftKeyboard(draftId: string) {
  return {
    inline_keyboard: [
      [
        { text: "✅ Confirm", callback_data: buildCallbackData("confirm", draftId) },
        { text: "✏️ Edit", callback_data: buildCallbackData("edit", draftId) },
        { text: "✖️ Cancel", callback_data: buildCallbackData("cancel", draftId) },
      ],
    ],
  };
}

export function formatDraftPreview(input: {
  title: string;
  source: "voice" | "text";
  heard?: string | null;
  assignee: string | null;
  ambiguousAssignee?: string | null;
  dueDate: string | null;
  priority: string;
  where: string;
}): string {
  return [
    input.source === "voice" ? "🎙️ New task from your voice note" : "📝 New task",
    input.heard ? `Heard: “${input.heard.slice(0, 200)}”` : null,
    "",
    `Title: ${input.title}`,
    `Assignee: ${input.assignee ?? "nobody (just you)"}`,
    `Due: ${formatDueLabel(input.dueDate)}`,
    input.priority === "HIGH" ? "Priority: High" : null,
    `Where: ${input.where}`,
    input.ambiguousAssignee ? `⚠️ More than one "${input.ambiguousAssignee}" here, so I left the assignee empty. Use the full name or set it in the app.` : null,
    "",
    "Tap Confirm to create it. Expires in 30 minutes.",
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

// ---- Context (who/where can this user create tasks) ----

type WorkspaceCtx = { id: string; name: string; members: ParserMember[] };

async function loadContext(userId: string) {
  const memberships = await prisma.workspaceMember.findMany({
    where: { userId, workspace: { archivedAt: null } },
    select: {
      role: true,
      workspace: { select: { id: true, name: true, members: { select: { user: { select: { id: true, name: true } } }, take: 500 } } },
    },
    orderBy: { id: "asc" },
    take: 50,
  });
  const workspaces: WorkspaceCtx[] = memberships
    .filter((m) => m.role !== "VIEWER")
    .map((m) => ({
      id: m.workspace.id,
      name: m.workspace.name,
      members: m.workspace.members.map((x) => ({ id: x.user.id, name: x.user.name })),
    }));
  const projectRows = workspaces.length
    ? await prisma.project.findMany({
        where: visibleProjectWhere({ workspaceId: { in: workspaces.map((w) => w.id) }, archived: false }),
        select: { id: true, name: true, workspaceId: true },
        take: 300,
      })
    : [];
  const recent = await prisma.task.findFirst({
    where: visibleTaskWhere({ userId, archived: false }),
    orderBy: { createdAt: "desc" },
    select: { workspaceId: true, projectId: true },
  });
  return { workspaces, projects: projectRows as ParserProject[], recent };
}

type Resolved = { parsed: ParsedTaskDraft; workspace: WorkspaceCtx | null; projectId: string | null };

/** Parse, then decide the workspace/project: stated project > workspace where the assignee is a member > most recent. */
export async function resolveDraft(
  userId: string,
  text: string,
  now: Date
): Promise<Resolved | { error: string }> {
  const { workspaces, projects, recent } = await loadContext(userId);
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const defaultWs = (recent?.workspaceId ? byId.get(recent.workspaceId) : null) ?? (recent ? null : workspaces[0] ?? null);

  const run = (ws: WorkspaceCtx | null) => parseTaskDraft(text, { now, members: ws?.members ?? [], projects });
  let workspace = defaultWs;
  let parsed = run(workspace);
  if ("error" in parsed) return parsed;

  const statedProjectId = parsed.projectId;
  if (statedProjectId) {
    const owner = byId.get(projects.find((p) => p.id === statedProjectId)?.workspaceId ?? "") ?? null;
    if (owner && owner.id !== workspace?.id) {
      workspace = owner;
      const again = run(workspace);
      if (!("error" in again)) parsed = again;
    }
  } else if (!parsed.assigneeId && !parsed.assignSelf && !parsed.ambiguousAssignee) {
    for (const ws of workspaces) {
      if (ws.id === workspace?.id) continue;
      const attempt = run(ws);
      if (!("error" in attempt) && attempt.assigneeId) {
        workspace = ws;
        parsed = attempt;
        break;
      }
    }
  }

  const wsProjects = projects.filter((p) => p.workspaceId === workspace?.id);
  if (isVoiceTaskLlmConfigured() && workspace) {
    parsed = await refineWithLlm(text, parsed, {
      todayIst: istToday(now).toISOString().slice(0, 10),
      members: workspace.members,
      projects: wsProjects,
    });
  }

  if (!workspace) return { parsed: { ...parsed, assigneeId: null, assigneeName: null, projectId: null, projectName: null }, workspace: null, projectId: null };
  if (parsed.assignSelf && !parsed.assigneeId) {
    parsed = { ...parsed, assigneeId: userId, assigneeName: "you" };
  }
  let projectId = parsed.projectId;
  if (!projectId && recent?.projectId && recent.workspaceId === workspace.id && wsProjects.some((p) => p.id === recent.projectId)) {
    projectId = recent.projectId;
  }
  return { parsed, workspace, projectId };
}

// ---- Creating a draft + preview ----

export type DraftUser = { id: string; telegramVoiceTasksEnabled?: boolean };

async function draftsToday(userId: string, now: Date): Promise<number> {
  return prisma.telegramTaskDraft.count({
    where: { userId, createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60_000) }, NOT: { status: "SUPERSEDED" } },
  });
}

export async function createDraftAndPreview(params: {
  user: DraftUser;
  chatId: string;
  replyToMessageId: number;
  text: string;
  source: "voice" | "text";
  now: Date;
  /** When the user edited a preview, the old draft is superseded (and not counted against the limit). */
  replacesDraftId?: string;
}): Promise<string> {
  const { user, chatId, text, source, now } = params;
  const send = async (t: string) => {
    await sendTelegramMessage(chatId, t, params.replyToMessageId);
    return t;
  };

  if (!params.replacesDraftId) {
    const used = await draftsToday(user.id, now);
    if (used >= dailyDraftLimit()) return send(`Daily limit reached (${dailyDraftLimit()} Telegram tasks in 24h). Create it in the app, or try again tomorrow.`);
  }

  const resolved = await resolveDraft(user.id, text, now);
  if ("error" in resolved) return send(resolved.error);
  const { parsed, workspace, projectId } = resolved;

  const projectLabel = projectId
    ? (await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }))?.name ?? null
    : null;
  const where = !workspace
    ? "Personal tasks"
    : projectLabel
      ? `${projectLabel} · ${workspace.name}`
      : `${workspace.name} (default project)`;

  const draft = await prisma.telegramTaskDraft.create({
    data: {
      userId: user.id,
      chatId,
      source,
      rawText: text.slice(0, 2000),
      title: parsed.title.slice(0, 500),
      priority: parsed.priority,
      dueDate: parsed.dueDate ? new Date(`${parsed.dueDate}T00:00:00.000Z`) : null,
      assigneeId: parsed.assigneeId,
      workspaceId: workspace?.id ?? null,
      projectId,
      expiresAt: new Date(now.getTime() + DRAFT_TTL_MS),
    },
    select: { id: true },
  });
  if (params.replacesDraftId) {
    await prisma.telegramTaskDraft.updateMany({
      where: { id: params.replacesDraftId, userId: user.id, status: "PENDING" },
      data: { status: "SUPERSEDED" },
    });
  }

  const preview = formatDraftPreview({
    title: parsed.title,
    source,
    heard: source === "voice" ? text : null,
    assignee: parsed.assigneeName,
    ambiguousAssignee: parsed.ambiguousAssignee,
    dueDate: parsed.dueDate,
    priority: parsed.priority,
    where,
  });
  const sent = await sendTelegramMessage(chatId, preview, params.replyToMessageId, { replyMarkup: draftKeyboard(draft.id) });
  if (sent.messageId) {
    await prisma.telegramTaskDraft.update({ where: { id: draft.id }, data: { telegramMessageId: sent.messageId } });
  }
  return preview;
}

/** If this message replies to a still-pending preview, it is a correction ("Edit"). */
export async function findEditableDraft(userId: string, chatId: string, replyToMessageId: number | undefined, now: Date) {
  if (!replyToMessageId) return null;
  return prisma.telegramTaskDraft.findFirst({
    where: { userId, chatId, telegramMessageId: String(replyToMessageId), status: "PENDING", expiresAt: { gt: now } },
    select: { id: true },
  });
}

// ---- Voice ----

export async function handleVoiceNote(params: {
  user: DraftUser;
  chatId: string;
  messageId: number;
  voice: TelegramVoice;
  replyToMessageId?: number;
  now: Date;
}): Promise<string> {
  const { chatId, voice } = params;
  const say = async (t: string) => {
    await sendTelegramMessage(chatId, t, params.messageId);
    return t;
  };
  if (!isVoiceSttConfigured()) {
    return say("Voice notes aren't set up on this server yet. Send the task as text instead, e.g. “Rahul ko kal tak login bug fix karna hai”.");
  }
  if ((voice.duration ?? 0) > MAX_VOICE_SECONDS) return say(`That voice note is too long (max ${MAX_VOICE_SECONDS}s). Keep it to one task.`);
  const audio = await downloadTelegramFile(voice.file_id);
  if (!audio) return say("I couldn't download that voice note. Please try again, or send the task as text.");
  const stt = await transcribeAudio(audio, voice.mime_type || "audio/ogg");
  if (!stt.ok) {
    return say(stt.reason === "empty" ? "I couldn't hear any words in that. Please try again." : "I couldn't transcribe that voice note. Please try again, or send the task as text.");
  }
  const editing = await findEditableDraft(params.user.id, chatId, params.replyToMessageId, params.now);
  return createDraftAndPreview({
    user: params.user,
    chatId,
    replyToMessageId: params.messageId,
    text: stt.text,
    source: "voice",
    now: params.now,
    replacesDraftId: editing?.id,
  });
}

// ---- Confirm / cancel ----

export async function confirmDraft(userId: string, draftId: string, now = new Date()): Promise<{ ok: boolean; message: string }> {
  // Claim first so a double tap (or Telegram retry) can only create one task.
  const claimed = await prisma.telegramTaskDraft.updateMany({
    where: { id: draftId, userId, status: "PENDING", expiresAt: { gt: now } },
    data: { status: "CONFIRMED" },
  });
  if (claimed.count === 0) {
    const d = await prisma.telegramTaskDraft.findFirst({ where: { id: draftId, userId }, select: { status: true } });
    if (!d) return { ok: false, message: "I couldn't find that draft." };
    if (d.status === "CONFIRMED") return { ok: true, message: "That task was already created. ✅" };
    if (d.status === "CANCELLED" || d.status === "SUPERSEDED") return { ok: false, message: "That draft was cancelled or replaced." };
    return { ok: false, message: "That draft expired. Send the task again." };
  }
  const draft = await prisma.telegramTaskDraft.findUnique({ where: { id: draftId } });
  const release = () => prisma.telegramTaskDraft.updateMany({ where: { id: draftId, taskId: null }, data: { status: "PENDING" } });
  if (!draft) return { ok: false, message: "I couldn't find that draft." };

  try {
    const owner = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, telegramVoiceTasksEnabled: true } });
    if (!isVoiceTasksFlagOn() || owner?.telegramVoiceTasksEnabled === false) {
      await release();
      return { ok: false, message: "Telegram task creation is turned off for your account." };
    }

    // Same permission rules as POST /api/tasks.
    let position = 0;
    let projectId: string | null = null;
    let sectionId: string | null = null;
    let workspaceName: string | undefined;
    if (draft.workspaceId) {
      const membership = await getWorkspaceMembership(userId, draft.workspaceId);
      if (!membership) {
        await release();
        return { ok: false, message: "You're no longer a member of that workspace." };
      }
      if (!canEditWorkspaceTasks(membership)) {
        await release();
        return { ok: false, message: "Viewers can't create tasks in that workspace." };
      }
      const placement = await placementForNewTask({ userId, workspaceId: draft.workspaceId, projectId: draft.projectId });
      projectId = placement.projectId;
      sectionId = placement.sectionId;
      position = placement.position;
      workspaceName = (await prisma.workspace.findUnique({ where: { id: draft.workspaceId }, select: { name: true } }))?.name;
    } else {
      const max = await prisma.task.aggregate({ where: visibleTaskWhere({ userId, workspaceId: null }), _max: { position: true } });
      position = (max._max.position ?? 0) + 1;
    }

    const task = await prisma.task.create({
      data: {
        title: draft.title,
        priority: draft.priority === "HIGH" ? "HIGH" : "MEDIUM",
        status: "PENDING",
        dueDate: draft.dueDate,
        workspaceId: draft.workspaceId,
        projectId,
        sectionId,
        position,
        userId,
      },
    });
    await prisma.telegramTaskDraft.update({ where: { id: draftId }, data: { taskId: task.id } });

    let assigneeName: string | null = null;
    if (draft.workspaceId) {
      await followTask(task.id, [userId]);
      if (draft.assigneeId) {
        await syncTaskAssignees({
          taskId: task.id,
          workspaceId: draft.workspaceId,
          assigneeIds: [draft.assigneeId],
          primaryAssigneeId: draft.assigneeId,
          actorId: userId,
          actorName: owner?.name,
          taskTitle: task.title,
          workspaceName,
        });
        await runAutomationsForTrigger(draft.workspaceId, "task_assigned", {
          taskId: task.id,
          taskTitle: task.title,
          workspaceId: draft.workspaceId,
          assigneeIds: [draft.assigneeId],
        });
        assigneeName = draft.assigneeId === userId ? "you" : (await prisma.user.findUnique({ where: { id: draft.assigneeId }, select: { name: true } }))?.name ?? null;
      }
    }

    await logTaskActivity(task.id, "created", `Task "${task.title}" created (via Telegram ${draft.source === "voice" ? "voice note" : "message"})`);
    if (draft.workspaceId) {
      await recordAudit({
        workspaceId: draft.workspaceId,
        actorId: userId,
        action: "task.created",
        targetType: "task",
        targetId: task.id,
        targetLabel: task.title,
        details: { via: "telegram", source: draft.source },
      });
    }
    try {
      broadcastTaskEvent({ type: "task:created", workspaceId: task.workspaceId, ownerId: userId, actorId: userId, taskId: task.id });
    } catch {
      // realtime is best-effort
    }

    const bits = [assigneeName ? `assigned to ${assigneeName}` : null, draft.dueDate ? `due ${formatDueLabel(draft.dueDate.toISOString().slice(0, 10))}` : null].filter(Boolean);
    return { ok: true, message: `✅ Created: “${task.title}”${bits.length ? `\n${bits.join(" · ")}` : ""}` };
  } catch (error) {
    // Nothing was created if we failed before task.create; let the user tap again. Never leak internals.
    const created = await prisma.telegramTaskDraft.findUnique({ where: { id: draftId }, select: { taskId: true } }).catch(() => null);
    if (!created?.taskId) await release().catch(() => undefined);
    const friendly = error instanceof Error && (error as { status?: number }).status === 403 ? error.message : null;
    console.warn("[telegram:voice] confirm failed", error instanceof Error ? error.name : "unknown");
    return { ok: false, message: friendly ?? "Sorry, I couldn't create that task. Please try again." };
  }
}

export async function cancelDraft(userId: string, draftId: string): Promise<boolean> {
  const res = await prisma.telegramTaskDraft.updateMany({ where: { id: draftId, userId, status: "PENDING" }, data: { status: "CANCELLED" } });
  return res.count > 0;
}

// ---- Telegram callback_query ----

export type TelegramCallbackQuery = {
  id: string;
  data?: string;
  from?: { id: number | string };
  message?: { message_id: number; chat: { id: number | string; type?: string } };
};

export async function handleCallbackQuery(cb: TelegramCallbackQuery, now = new Date()): Promise<string | null> {
  const action = parseCallbackData(cb.data);
  const chat = cb.message?.chat;
  if (!action || !chat || (chat.type && chat.type !== "private")) {
    await answerTelegramCallback(cb.id);
    return null;
  }
  const chatId = String(chat.id);
  const user = await prisma.user.findUnique({ where: { telegramChatId: chatId }, select: { id: true } });
  if (!user) {
    await answerTelegramCallback(cb.id, "This chat isn't linked.");
    return null;
  }
  const draft = await prisma.telegramTaskDraft.findFirst({ where: { id: action.draftId, userId: user.id, chatId }, select: { id: true } });
  if (!draft) {
    await answerTelegramCallback(cb.id, "Draft not found.");
    return null;
  }
  const messageId = cb.message?.message_id;
  const say = async (text: string) => {
    await sendTelegramMessage(chatId, text, messageId);
    return text;
  };

  if (action.action === "edit") {
    await answerTelegramCallback(cb.id);
    return say("Send the corrected task (text or voice note) as a reply to the preview.");
  }
  if (action.action === "cancel") {
    const ok = await cancelDraft(user.id, draft.id);
    await answerTelegramCallback(cb.id, ok ? "Cancelled" : "Already handled");
    if (messageId) await clearTelegramButtons(chatId, messageId);
    return ok ? say("Cancelled. No task was created.") : null;
  }
  const result = await confirmDraft(user.id, draft.id, now);
  await answerTelegramCallback(cb.id, result.ok ? "Created" : undefined);
  if (messageId && (result.ok || /expired|cancelled|replaced|already/i.test(result.message))) await clearTelegramButtons(chatId, messageId);
  return say(result.message);
}
