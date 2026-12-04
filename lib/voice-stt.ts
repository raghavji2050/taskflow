/**
 * Pluggable speech-to-text for Telegram voice notes. Works with any OpenAI-compatible
 * `/audio/transcriptions` endpoint (OpenAI Whisper, Groq, self-hosted faster-whisper, ...).
 * Without VOICE_STT_API_KEY voice notes are simply not supported (text tasks still work).
 */

const DEFAULT_URL = "https://api.openai.com/v1/audio/transcriptions";
const DEFAULT_MODEL = "whisper-1";
/** Biases Whisper to Roman-script Hinglish so names and "kal tak" survive. */
const PROMPT = "Rahul ko kal tak login bug fix karna hai. Priya ko parson tak report bhejni hai. Hinglish, Roman script.";

export function isVoiceSttConfigured(): boolean {
  return !!process.env.VOICE_STT_API_KEY;
}

export type SttResult = { ok: true; text: string } | { ok: false; reason: "not_configured" | "failed" | "empty" };

export async function transcribeAudio(audio: Uint8Array, mimeType = "audio/ogg", filename = "voice.ogg"): Promise<SttResult> {
  const key = process.env.VOICE_STT_API_KEY;
  if (!key) return { ok: false, reason: "not_configured" };
  try {
    const form = new FormData();
    form.append("file", new Blob([audio as BlobPart], { type: mimeType }), filename);
    form.append("model", process.env.VOICE_STT_MODEL?.trim() || DEFAULT_MODEL);
    form.append("prompt", PROMPT);
    form.append("response_format", "json");
    const language = process.env.VOICE_STT_LANGUAGE?.trim();
    if (language) form.append("language", language);
    const res = await fetch(process.env.VOICE_STT_API_URL?.trim() || DEFAULT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn("[voice-stt] provider error", res.status);
      return { ok: false, reason: "failed" };
    }
    const data = (await res.json().catch(() => null)) as { text?: string } | null;
    const text = (data?.text ?? "").replace(/\s+/g, " ").trim();
    return text ? { ok: true, text } : { ok: false, reason: "empty" };
  } catch (error) {
    console.warn("[voice-stt] request failed", error instanceof Error ? error.name : "unknown");
    return { ok: false, reason: "failed" };
  }
}
