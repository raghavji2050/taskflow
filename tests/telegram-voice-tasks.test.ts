import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  task: { findFirst: vi.fn(), create: vi.fn(), aggregate: vi.fn() },
  workspaceMember: { findMany: vi.fn() },
  workspace: { findUnique: vi.fn() },
  project: { findMany: vi.fn(), findUnique: vi.fn() },
  user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
  telegramTaskDraft: {
    count: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
  },
  telegramDigestLog: { findFirst: vi.fn(), create: vi.fn() },
}));
const mocks = vi.hoisted(() => ({
  getWorkspaceMembership: vi.fn(),
  placementForNewTask: vi.fn(),
  syncTaskAssignees: vi.fn(),
  followTask: vi.fn(),
  runAutomationsForTrigger: vi.fn(),
  recordAudit: vi.fn(),
  logTaskActivity: vi.fn(),
  broadcast: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/realtime", () => ({ broadcastTaskEvent: mocks.broadcast }));
vi.mock("@/lib/projects", () => ({ nextSectionPosition: vi.fn(async () => 0), placementForNewTask: mocks.placementForNewTask }));
vi.mock("@/lib/workspace", async () => {
  const actual = await vi.importActual<typeof import("@/lib/workspace-permissions")>("@/lib/workspace-permissions");
  return { canEditWorkspaceTasks: actual.canEditWorkspaceTasks, getWorkspaceMembership: mocks.getWorkspaceMembership };
});
vi.mock("@/lib/task-assignees", () => ({ syncTaskAssignees: mocks.syncTaskAssignees }));
vi.mock("@/lib/task-followers", () => ({ followTask: mocks.followTask }));
vi.mock("@/lib/automations", () => ({ runAutomationsForTrigger: mocks.runAutomationsForTrigger }));
vi.mock("@/lib/audit", () => ({ recordAudit: mocks.recordAudit }));
vi.mock("@/lib/activity", () => ({ logTaskActivity: mocks.logTaskActivity }));

import { handleTelegramUpdate, getTelegramStatus, telegramPrefsSchema } from "@/lib/telegram-nudges";
import { buildCallbackData, confirmDraft, dailyDraftLimit, parseCallbackData, draftKeyboard } from "@/lib/telegram-voice-tasks";
import { mergeHints } from "@/lib/voice-task-llm";
import { POST as webhookPOST } from "@/app/api/telegram/webhook/route";

const NOW = new Date("2026-12-04T06:00:00Z");
const fetchMock = vi.fn();
const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "NEXT_PUBLIC_TELEGRAM_BOT_USERNAME", "TELEGRAM_VOICE_TASKS_ENABLED", "TELEGRAM_VOICE_DAILY_LIMIT", "VOICE_STT_API_KEY", "VOICE_TASK_LLM_API_KEY"];

const textUpdate = (text: string, extra: Record<string, unknown> = {}) => ({
  message: { message_id: 10, text, chat: { id: 555, type: "private" }, ...extra },
});

function tgBodies(method: string) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith(`/${method}`))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

function workspaceFixture(role = "MEMBER") {
  db.workspaceMember.findMany.mockResolvedValue([
    {
      role,
      workspace: {
        id: "w1",
        name: "Acme",
        members: [
          { user: { id: "u1", name: "Raghav Ji" } },
          { user: { id: "u-rahul", name: "Rahul Sharma" } },
        ],
      },
    },
  ]);
  db.project.findMany.mockResolvedValue([{ id: "p1", name: "Website", workspaceId: "w1" }]);
  db.task.findFirst.mockResolvedValue({ workspaceId: "w1", projectId: "p1" });
  db.project.findUnique.mockResolvedValue({ name: "Website" });
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { message_id: 77 } }) });
  vi.stubGlobal("fetch", fetchMock);
  db.user.findUnique.mockResolvedValue({ id: "u1", telegramVoiceTasksEnabled: true, name: "Raghav Ji" });
  db.telegramTaskDraft.count.mockResolvedValue(0);
  db.telegramTaskDraft.create.mockResolvedValue({ id: "draft_abcdef12" });
  db.telegramTaskDraft.findFirst.mockResolvedValue(null);
  workspaceFixture();
});

describe("routing text messages", () => {
  it("flag off: free text keeps the old 'didn't get that' reply and creates no draft", async () => {
    const reply = await handleTelegramUpdate(textUpdate("Rahul ko kal tak login bug fix karna hai"), NOW);
    expect(reply).toMatch(/didn't get that/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });

  it("flag on: free text becomes a draft with Confirm / Edit / Cancel buttons, and NO task yet", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    const reply = await handleTelegramUpdate(textUpdate("Rahul ko kal tak login bug fix karna hai"), NOW);
    expect(reply).toContain("Title: Login bug fix");
    expect(reply).toContain("Assignee: Rahul Sharma");
    expect(reply).toContain("Due: Sat, 5 Dec");
    expect(reply).toContain("Website · Acme");
    expect(db.task.create).not.toHaveBeenCalled();
    expect(db.telegramTaskDraft.create.mock.calls[0][0].data).toMatchObject({
      userId: "u1",
      chatId: "555",
      title: "Login bug fix",
      assigneeId: "u-rahul",
      workspaceId: "w1",
      projectId: "p1",
      source: "text",
    });
    const [send] = tgBodies("sendMessage");
    const buttons = send.reply_markup.inline_keyboard[0].map((b: { callback_data: string }) => b.callback_data);
    expect(buttons).toEqual(["tv:c:draft_abcdef12", "tv:e:draft_abcdef12", "tv:x:draft_abcdef12"]);
    expect(db.telegramTaskDraft.update).toHaveBeenCalledWith({ where: { id: "draft_abcdef12" }, data: { telegramMessageId: "77" } });
  });

  it("existing commands still win over new-task parsing", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    db.telegramDigestLog.findFirst.mockResolvedValue({ taskIdsJson: "[]" });
    const reply = await handleTelegramUpdate(textUpdate("done"), NOW);
    expect(reply).toMatch(/couldn't find tasks/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });

  it("an unknown reply to a digest is not turned into a task", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    const reply = await handleTelegramUpdate(textUpdate("thanks a lot buddy", { reply_to_message: { message_id: 5 } }), NOW);
    expect(reply).toMatch(/didn't get that/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });

  it("single stray word is chatter; /task forces a draft", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    expect(await handleTelegramUpdate(textUpdate("hello"), NOW)).toMatch(/didn't get that/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
    const reply = await handleTelegramUpdate(textUpdate("/task invoice"), NOW);
    expect(reply).toContain("Title: Invoice");
  });

  it("per-user toggle off disables drafts", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    db.user.findUnique.mockResolvedValue({ id: "u1", telegramVoiceTasksEnabled: false });
    const reply = await handleTelegramUpdate(textUpdate("Rahul ko kal tak login bug fix karna hai"), NOW);
    expect(reply).toMatch(/didn't get that/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });

  it("enforces the daily limit", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    db.telegramTaskDraft.count.mockResolvedValue(20);
    const reply = await handleTelegramUpdate(textUpdate("Rahul ko kal tak login bug fix karna hai"), NOW);
    expect(reply).toMatch(/Daily limit reached \(20/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
    process.env.TELEGRAM_VOICE_DAILY_LIMIT = "3";
    expect(dailyDraftLimit()).toBe(3);
  });

  it("a reply to a pending preview edits it: new draft replaces the old one", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    db.telegramTaskDraft.findFirst.mockResolvedValue({ id: "old_draft_1" });
    db.telegramTaskDraft.count.mockResolvedValue(99); // edits don't count against the limit
    const reply = await handleTelegramUpdate(textUpdate("Priya nahi, Rahul ko parson tak homepage copy likhni hai", { reply_to_message: { message_id: 77 } }), NOW);
    expect(reply).toContain("Assignee: Rahul Sharma");
    expect(db.telegramTaskDraft.updateMany).toHaveBeenCalledWith({ where: { id: "old_draft_1", userId: "u1", status: "PENDING" }, data: { status: "SUPERSEDED" } });
  });

  it("unlinked chats cannot create drafts", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    db.user.findUnique.mockResolvedValue(null);
    expect(await handleTelegramUpdate(textUpdate("Rahul ko kal tak login bug fix karna hai"), NOW)).toMatch(/isn't linked/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });
});

describe("voice notes", () => {
  const voiceUpdate = { message: { message_id: 11, voice: { file_id: "F1", duration: 5, mime_type: "audio/ogg" }, chat: { id: 555, type: "private" } } };

  it("gives a helpful reply when voice is not enabled / not configured", async () => {
    expect(await handleTelegramUpdate(voiceUpdate, NOW)).toMatch(/Voice tasks aren't enabled/);
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    expect(await handleTelegramUpdate(voiceUpdate, NOW)).toMatch(/Voice notes aren't set up/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });

  it("rejects very long voice notes", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    process.env.VOICE_STT_API_KEY = "stt-key";
    const long = { message: { ...voiceUpdate.message, voice: { file_id: "F1", duration: 600 } } };
    expect(await handleTelegramUpdate(long, NOW)).toMatch(/too long/);
  });

  it("downloads, transcribes and previews", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    process.env.VOICE_STT_API_KEY = "stt-key";
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/getFile")) return { ok: true, json: async () => ({ ok: true, result: { file_path: "voice/a.oga", file_size: 1000 } }) };
      if (u.includes("/file/bot")) return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
      if (u.includes("audio/transcriptions")) return { ok: true, json: async () => ({ text: "Rahul ko kal tak login bug fix karna hai" }) };
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 78 } }) };
    });
    const reply = await handleTelegramUpdate(voiceUpdate, NOW);
    expect(reply).toContain("🎙️");
    expect(reply).toContain("Title: Login bug fix");
    expect(db.telegramTaskDraft.create.mock.calls[0][0].data.source).toBe("voice");
    expect(db.task.create).not.toHaveBeenCalled();
    // The STT key goes only to the STT provider, never into a Telegram call.
    const stt = fetchMock.mock.calls.find(([u]) => String(u).includes("audio/transcriptions"))!;
    expect((stt[1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer stt-key" });
  });

  it("transcription failure is friendly", async () => {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    process.env.VOICE_STT_API_KEY = "stt-key";
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/getFile")) return { ok: true, json: async () => ({ ok: true, result: { file_path: "voice/a.oga" } }) };
      if (u.includes("/file/bot")) return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
      if (u.includes("audio/transcriptions")) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 78 } }) };
    });
    expect(await handleTelegramUpdate(voiceUpdate, NOW)).toMatch(/couldn't transcribe/);
    expect(db.telegramTaskDraft.create).not.toHaveBeenCalled();
  });
});

describe("confirm / cancel", () => {
  const draftRow = {
    id: "draft_abcdef12",
    userId: "u1",
    source: "voice",
    title: "Login bug fix",
    priority: "MEDIUM",
    dueDate: new Date("2026-12-05T00:00:00Z"),
    assigneeId: "u-rahul",
    workspaceId: "w1",
    projectId: "p1",
  };

  function confirmFixture(membershipRole = "MEMBER") {
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "true";
    db.telegramTaskDraft.updateMany.mockResolvedValue({ count: 1 });
    db.telegramTaskDraft.findUnique.mockResolvedValue(draftRow);
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id === "u-rahul" ? { name: "Rahul Sharma" } : { name: "Raghav Ji", telegramVoiceTasksEnabled: true, id: "u1" }
    );
    mocks.getWorkspaceMembership.mockResolvedValue({ role: membershipRole, canInviteMembers: false });
    mocks.placementForNewTask.mockResolvedValue({ projectId: "p1", sectionId: "s1", position: 4 });
    db.workspace.findUnique.mockResolvedValue({ name: "Acme" });
    db.task.create.mockResolvedValue({ id: "t1", title: "Login bug fix", workspaceId: "w1" });
  }

  it("creates the task, assigns, logs activity + audit — only on Confirm", async () => {
    confirmFixture();
    const res = await confirmDraft("u1", "draft_abcdef12", NOW);
    expect(res.ok).toBe(true);
    expect(res.message).toContain("Created: “Login bug fix”");
    expect(res.message).toContain("assigned to Rahul Sharma");
    expect(db.task.create.mock.calls[0][0].data).toMatchObject({ title: "Login bug fix", userId: "u1", workspaceId: "w1", projectId: "p1", sectionId: "s1", status: "PENDING" });
    expect(mocks.placementForNewTask).toHaveBeenCalledWith({ userId: "u1", workspaceId: "w1", projectId: "p1" });
    expect(mocks.syncTaskAssignees).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t1", assigneeIds: ["u-rahul"], actorId: "u1" }));
    expect(mocks.logTaskActivity).toHaveBeenCalledWith("t1", "created", expect.stringContaining("via Telegram voice note"));
    expect(mocks.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "task.created", workspaceId: "w1", actorId: "u1", details: { via: "telegram", source: "voice" } }));
    expect(db.telegramTaskDraft.update).toHaveBeenCalledWith({ where: { id: "draft_abcdef12" }, data: { taskId: "t1" } });
  });

  it("viewers cannot create; draft is released, nothing created", async () => {
    confirmFixture("VIEWER");
    const res = await confirmDraft("u1", "draft_abcdef12", NOW);
    expect(res).toEqual({ ok: false, message: "Viewers can't create tasks in that workspace." });
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("non-members cannot create", async () => {
    confirmFixture();
    mocks.getWorkspaceMembership.mockResolvedValue(null);
    expect((await confirmDraft("u1", "draft_abcdef12", NOW)).ok).toBe(false);
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("project permission failures surface and create nothing", async () => {
    confirmFixture();
    mocks.placementForNewTask.mockRejectedValue(Object.assign(new Error("You do not have permission to add tasks to this project"), { status: 403 }));
    const res = await confirmDraft("u1", "draft_abcdef12", NOW);
    expect(res.message).toBe("You do not have permission to add tasks to this project");
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("a double tap creates only one task", async () => {
    confirmFixture();
    db.telegramTaskDraft.updateMany.mockResolvedValueOnce({ count: 0 });
    db.telegramTaskDraft.findFirst.mockResolvedValue({ status: "CONFIRMED" });
    const res = await confirmDraft("u1", "draft_abcdef12", NOW);
    expect(res.message).toMatch(/already created/);
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("expired and cancelled drafts do not create", async () => {
    confirmFixture();
    db.telegramTaskDraft.updateMany.mockResolvedValue({ count: 0 });
    db.telegramTaskDraft.findFirst.mockResolvedValue({ status: "PENDING" });
    expect((await confirmDraft("u1", "draft_abcdef12", NOW)).message).toMatch(/expired/);
    db.telegramTaskDraft.findFirst.mockResolvedValue({ status: "CANCELLED" });
    expect((await confirmDraft("u1", "draft_abcdef12", NOW)).message).toMatch(/cancelled/);
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("the claim is scoped to the draft owner and expiry", async () => {
    confirmFixture();
    await confirmDraft("u1", "draft_abcdef12", NOW);
    expect(db.telegramTaskDraft.updateMany.mock.calls[0][0].where).toEqual({ id: "draft_abcdef12", userId: "u1", status: "PENDING", expiresAt: { gt: NOW } });
  });

  it("callback: Confirm button creates the task via webhook update and clears the buttons", async () => {
    confirmFixture();
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string; telegramChatId?: string } }) => {
      if (where.telegramChatId) return { id: "u1" };
      if (where.id === "u-rahul") return { name: "Rahul Sharma" };
      return { name: "Raghav Ji", telegramVoiceTasksEnabled: true };
    });
    db.telegramTaskDraft.findFirst.mockResolvedValue({ id: "draft_abcdef12" });
    const reply = await handleTelegramUpdate(
      { callback_query: { id: "cb1", data: "tv:c:draft_abcdef12", message: { message_id: 77, chat: { id: 555, type: "private" } } } },
      NOW
    );
    expect(reply).toContain("Created");
    expect(db.task.create).toHaveBeenCalledTimes(1);
    expect(tgBodies("answerCallbackQuery")[0]).toMatchObject({ callback_query_id: "cb1" });
    expect(tgBodies("editMessageReplyMarkup")[0]).toMatchObject({ chat_id: "555", message_id: 77, reply_markup: { inline_keyboard: [] } });
  });

  it("callback: someone else's chat cannot confirm (draft lookup is scoped to user + chat)", async () => {
    confirmFixture();
    db.user.findUnique.mockResolvedValue({ id: "u-other" });
    db.telegramTaskDraft.findFirst.mockResolvedValue(null);
    const reply = await handleTelegramUpdate(
      { callback_query: { id: "cb2", data: "tv:c:draft_abcdef12", message: { message_id: 77, chat: { id: 999, type: "private" } } } },
      NOW
    );
    expect(reply).toBeNull();
    expect(db.telegramTaskDraft.findFirst.mock.calls[0][0].where).toEqual({ id: "draft_abcdef12", userId: "u-other", chatId: "999" });
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("callback: Cancel and Edit", async () => {
    db.user.findUnique.mockResolvedValue({ id: "u1" });
    db.telegramTaskDraft.findFirst.mockResolvedValue({ id: "draft_abcdef12" });
    db.telegramTaskDraft.updateMany.mockResolvedValue({ count: 1 });
    const msg = { message_id: 77, chat: { id: 555, type: "private" } };
    expect(await handleTelegramUpdate({ callback_query: { id: "c", data: "tv:x:draft_abcdef12", message: msg } }, NOW)).toMatch(/Cancelled/);
    expect(db.telegramTaskDraft.updateMany).toHaveBeenCalledWith({ where: { id: "draft_abcdef12", userId: "u1", status: "PENDING" }, data: { status: "CANCELLED" } });
    expect(await handleTelegramUpdate({ callback_query: { id: "c", data: "tv:e:draft_abcdef12", message: msg } }, NOW)).toMatch(/corrected task/);
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("callback data round-trips and rejects junk", () => {
    expect(parseCallbackData(buildCallbackData("confirm", "draft_abcdef12"))).toEqual({ action: "confirm", draftId: "draft_abcdef12" });
    expect(parseCallbackData("tv:z:abc")).toBeNull();
    expect(parseCallbackData("other")).toBeNull();
    expect(draftKeyboard("draft_abcdef12").inline_keyboard[0]).toHaveLength(3);
  });
});

describe("settings, optional LLM and webhook secret", () => {
  it("prefs schema accepts the voice toggle and rejects empty / bad input", () => {
    expect(telegramPrefsSchema.parse({ telegramVoiceTasksEnabled: false })).toEqual({ telegramVoiceTasksEnabled: false });
    expect(telegramPrefsSchema.parse({ telegramDigestEnabled: true })).toEqual({ telegramDigestEnabled: true });
    expect(() => telegramPrefsSchema.parse({})).toThrow();
    expect(() => telegramPrefsSchema.parse({ telegramVoiceTasksEnabled: "yes" })).toThrow();
  });

  it("status exposes the flag and the user's toggle", async () => {
    db.user.findUnique.mockResolvedValue({ telegramChatId: "555", telegramLinkedAt: NOW, telegramDigestEnabled: true, telegramVoiceTasksEnabled: false });
    expect(await getTelegramStatus("u1")).toMatchObject({ voiceTasksAvailable: false, telegramVoiceTasksEnabled: false });
    process.env.TELEGRAM_VOICE_TASKS_ENABLED = "1";
    expect(await getTelegramStatus("u1")).toMatchObject({ voiceTasksAvailable: true });
  });

  it("LLM hints are validated against real members/projects and bad dates are ignored", () => {
    const base = { title: "x", dueDate: null, priority: "MEDIUM" as const, assigneeId: null, assigneeName: null, ambiguousAssignee: null, assignSelf: false, projectId: null, projectName: null };
    const ctx = { members: [{ id: "u-rahul", name: "Rahul Sharma" }], projects: [{ id: "p1", name: "Website", workspaceId: "w1" }] };
    expect(mergeHints(base, { title: "Fix login bug", assignee: "rahul sharma", dueDate: "2026-12-05", project: "Website" }, ctx)).toMatchObject({
      title: "Fix login bug", assigneeId: "u-rahul", dueDate: "2026-12-05", projectId: "p1",
    });
    expect(mergeHints(base, { assignee: "Mallory", dueDate: "2026-02-31", project: "Nope" }, ctx)).toEqual(base);
  });

  it("webhook secret check stays: 401 without the header, and no update is processed", async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = "s3cret-value-ok";
    const body = JSON.stringify({ callback_query: { id: "x", data: "tv:c:draft_abcdef12", message: { message_id: 1, chat: { id: 555 } } } });
    const bad = await webhookPOST(new Request("http://x/api/telegram/webhook", { method: "POST", body }));
    expect(bad.status).toBe(401);
    expect(db.telegramTaskDraft.findFirst).not.toHaveBeenCalled();
    const ok = await webhookPOST(new Request("http://x/api/telegram/webhook", { method: "POST", body: "{}", headers: { "x-telegram-bot-api-secret-token": "s3cret-value-ok" } }));
    expect(ok.status).toBe(200);
  });
});
