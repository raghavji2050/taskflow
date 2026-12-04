# Telegram daily digest + reply-to-update

Each user can link Telegram in **Settings → Telegram daily digest & reply-to-update**. The daily cron
(`/api/cron/reminders`, 08:00 UTC) sends a numbered top-5 list. The user replies without opening the app:

| Reply | Effect |
| --- | --- |
| `done` / `1 done` / `done 1` | Marks the task completed (clears any blocker) |
| `blocked <reason>` / `2 blocked waiting on client` | Saves `blockerNote` + `blockedAt`, in-app alert to workspace owners/admins and the task creator |
| `snooze` / `snooze 3d` / `3 snooze 3d` / `+2d` | Moves the due date forward (default 2 days, 1–14) |
| `help`, `/unlink` | Command list / stop messages |

A number picks the task from the digest being replied to (or the latest digest from the last 3 days).
Every update re-checks that the user can still edit the task. Parsing lives in `lib/nudge-reply-parser.ts`
and is channel-agnostic, so WhatsApp can reuse it later.

## Env vars

- `TELEGRAM_BOT_TOKEN`: from @BotFather. If unset, everything no-ops (cron, settings show "not set up").
- `TELEGRAM_WEBHOOK_SECRET`: random string (A-Z, a-z, 0-9, `_`, `-`). The webhook returns 401 without it.
- `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME`: bot username without `@`, used for the `t.me/<bot>?start=<token>` link.

## Register the webhook (once)

```bash
curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" -d url=https://taskflow-vault.vercel.app/api/telegram/webhook -d secret_token=$TELEGRAM_WEBHOOK_SECRET -d 'allowed_updates=["message","callback_query"]'
```

> If the webhook was registered before voice tasks existed, run `setWebhook` again so `callback_query`
> (the Confirm / Edit / Cancel buttons) is delivered.

# Voice & text tasks (feature flag)

Send the bot a **voice note or a message** and it creates a task, after you confirm:

> "Rahul ko kal tak login bug fix karna hai" → Title *Login bug fix* · Assignee *Rahul* · Due *tomorrow (IST)*

1. The bot replies with a preview and **✅ Confirm / ✏️ Edit / ✖️ Cancel** buttons. **Nothing is created until Confirm.**
2. **Edit**: reply to the preview with the corrected text or voice note; a new preview replaces the old one.
3. Confirm re-checks permissions exactly like `POST /api/tasks` (workspace member, not a viewer, can edit the
   project, assignee still a workspace member). It writes the task activity ("created via Telegram") and, for
   workspace tasks, an audit-log entry `task.created` with `via: telegram`.
4. Drafts expire after 30 minutes. Double taps create only one task.

**What counts as a new task** (so the digest reply flow is untouched): a message is a new task when it starts with
`/task`, `task:`, `add task`, `naya task`, or when it is a voice note, or when it is free text (2+ words) that is
*not* a digest command (`done`, `blocked ...`, `snooze ...`, `help`, `/unlink`) and *not* a reply to a digest.
A reply to a digest message that isn't a command still gets "didn't get that". One stray word like "hi" is ignored.

**Parser** (`lib/voice-task-parser.ts`, deterministic, unit-tested): English + Hinglish (also Devanagari keywords from STT).
- Due: `aaj/today`, `kal/tomorrow`, `parson`, weekdays (`friday`, `agle somvar`; a weekday means the *next* one, never today),
  `next week/agle hafte` (next Monday), `in 3 days / 3 din mein`, `15 dec`, `dec 15`, `12/12` (DD/MM), `2026-12-31`. Calendar day in IST.
- Assignee: `Rahul ko ...`, `ask Rahul to ...`, `assign ... to Rahul`, `Rahul: ...`, `mujhe/mujh ko` (self). Only names that match a
  member of the chosen workspace (first or full name). Two people with the same first name → assignee left empty with a warning.
- Project: `#Name`, `in Name`, `Name project mein`. If not stated: the project of your most recent task, otherwise the
  workspace's default project (or a personal task if you have no workspace yet). If the assignee only exists in another of
  your workspaces, that workspace is used.
- `urgent / asap / zaroori` → High priority.

## Env vars (all optional; voice tasks are off unless the flag is set)

- `TELEGRAM_VOICE_TASKS_ENABLED`: `true` to turn the whole feature on (text + voice + settings toggle). Default off.
- `VOICE_STT_API_KEY`: key for an OpenAI-compatible speech-to-text API. Without it, text tasks work and voice notes get a
  "voice isn't set up, send text" reply.
- `VOICE_STT_API_URL` (default `https://api.openai.com/v1/audio/transcriptions`), `VOICE_STT_MODEL` (default `whisper-1`),
  `VOICE_STT_LANGUAGE` (optional hint; leave unset for Hinglish, since `hi` returns Devanagari).
- `TELEGRAM_VOICE_DAILY_LIMIT`: max drafts per user per 24h (default 20; edits don't count).
- `VOICE_TASK_LLM_API_KEY` (+ optional `VOICE_TASK_LLM_API_URL`, `VOICE_TASK_LLM_MODEL`, default `gpt-4o-mini`): optional LLM
  refinement through any OpenAI-compatible chat endpoint. It only suggests a title and name/date hints which are validated
  against real members/projects; any failure falls back to the parser. Off by default.

Users switch it on/off in **Settings → Telegram → "Create tasks from Telegram voice notes & messages"** (shown only when the flag is on).

## Setup steps

1. Add the env vars above in Vercel (at least `TELEGRAM_VOICE_TASKS_ENABLED=true`, plus `VOICE_STT_API_KEY` for voice) and redeploy.
2. Re-run `setWebhook` with `allowed_updates=["message","callback_query"]` (see above).
3. Send the bot: `Rahul ko kal tak login bug fix karna hai`, then tap Confirm.

Data: additive migration `20261204100000_telegram_voice_tasks` (`User.telegramVoiceTasksEnabled`, table `TelegramTaskDraft`).
Audio is sent only to the configured STT provider and is not stored; the draft stores the transcript.
