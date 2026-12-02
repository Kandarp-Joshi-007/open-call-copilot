import type { AnswerEvent, AnswerKind, Effort, MainEvent, SessionRecord, Settings, Speaker } from "../shared/types";
import { buildContext, interviewerPrompt, prompts, reviewPrompt, systemPrompt, type LlmProvider, type Prompt } from "./assistant";
import { isEcho } from "./echo";
import { looksLikeQuestion } from "./questions";
import type { DocumentStore, SessionStore } from "./store";
import type { Transcriber } from "./stt";

// Caller segments this close together are one utterance: a question split by
// a short pause. The answer starts on the first segment and restarts with the
// whole utterance if more of it arrives, instead of waiting out this time.
const QUESTION_SETTLE_MS = 900;
// The matching caller segment may still be decoding when the mic copy arrives.
const ECHO_HOLD_MS = 1500;
// Mock interview: the candidate is done answering after this much silence.
const MOCK_ANSWER_PAUSE_MS = 3500;
const LIVE_TRANSCRIPT_CHARS = 6000;
// If the voice never reports that it finished, stop ignoring the mic after
// roughly the time the words take to say, so the interview cannot stall.
const SPEAK_MS_PER_WORD = 600;
const SPEAK_GRACE_MS = 8000;
// The call is written to disk this often while it runs, so a crash or power
// cut loses a couple of seconds of transcript, not the whole call.
const SAVE_EVERY_MS = 2000;

export interface LiveDeps {
  provider(): LlmProvider;
  settings(): Settings;
  /** Model for notes and feedback after the call; "" keeps the session's answer model. */
  notesModel(): string;
  docs: DocumentStore;
  store: SessionStore;
  transcriber: Transcriber;
  /** Sends to the live session window. */
  send(channel: MainEvent, payload: unknown): void;
  sessionsChanged(): void;
  captureScreen(): Promise<string>;
}

/** The one session that is live: its transcript, answers and (for mock sessions) the AI interviewer. */
export class LiveController {
  record: SessionRecord | null = null;
  autoAnswer = true;
  private context = "";
  private nextSegment = 1;
  private nextAnswer = 1;
  private answeredUpTo = 0;
  /** Answers streaming right now. */
  private inflight = new Set<AbortController>();
  private saveTimer: NodeJS.Timeout | undefined;
  private pendingThem: string[] = [];
  /**
   * Set once the call audio produces speech. Until then the caller can only be
   * heard through the mic: the meeting plays on a speaker other than the
   * Windows default (the only one loopback records), or the interview is in
   * person. Questions on the mic are answered in the meantime.
   */
  private heardCaller = false;
  /** The auto answer to the utterance that is still being heard, if any. */
  private speculative: AbortController | null = null;
  /** Answers replaced by a fuller version of the same question. */
  private superseded = new WeakSet<AbortController>();
  private questionTimer: NodeJS.Timeout | undefined;
  // Mock interview state
  private asked = 0;
  private speaking = false;
  /** When the interviewer's voice last finished; Infinity while it is speaking. */
  private speakUntil = 0;
  private interviewerBusy = false;
  private answerSinceTurn = false;
  /** "me" sentences decoded but still held for the echo check. */
  private pendingMe = 0;
  private turnTimer: NodeJS.Timeout | undefined;
  private speakTimer: NodeJS.Timeout | undefined;
  private interviewerCtrl: AbortController | null = null;

  constructor(private deps: LiveDeps) {}

  get active(): boolean {
    return this.record?.state === "live";
  }

  start(record: SessionRecord): void {
    Object.assign(record, { state: "live", startedAt: Date.now(), endedAt: null, durationMs: 0, segments: [], answers: [], notes: "", feedback: "", chat: [] });
    this.record = record;
    this.context = buildContext(record, this.deps.docs);
    this.autoAnswer = this.deps.settings().autoAnswer;
    this.nextSegment = 1;
    this.nextAnswer = 1;
    this.answeredUpTo = 0;
    this.pendingThem = [];
    this.speculative = null;
    this.heardCaller = false;
    this.asked = 0;
    this.speaking = false;
    this.speakUntil = 0;
    this.interviewerBusy = false;
    this.answerSinceTurn = false;
    this.pendingMe = 0;
    this.deps.store.save(record);
    this.deps.sessionsChanged();
  }

  /** Called once the live window is ready, so the interviewer's first words are not missed. */
  windowReady(): void {
    if (this.record?.kind === "mock" && this.asked === 0 && !this.interviewerBusy) void this.interviewerTurn();
  }

  /** at: when the speech ended. Segments can arrive out of order (the caller is decoded first). */
  onSegment(speaker: Speaker, text: string, at = Date.now(), durationMs = 0): void {
    const r = this.record;
    if (!r || !this.active) return;

    if (speaker === "me") {
      // In a mock interview the mic hears the interviewer's voice. Anything that
      // began before the voice finished is dropped, judged by when it was said:
      // the last sentence is only decoded after the voice has stopped.
      if (r.kind === "mock" && at - durationMs < this.speakUntil) return;
      const heard = { text, at };
      this.pendingMe++;
      setTimeout(() => {
        this.pendingMe--;
        if (!this.active || isEcho(heard, r.segments.filter((s) => s.speaker === "them"))) return;
        this.addSegment("me", text, at);
        if (r.kind === "mock") {
          this.answerSinceTurn = true;
          this.scheduleInterviewerTurn();
        } else if (!this.heardCaller) {
          this.callerSaid(text);
        }
      }, ECHO_HOLD_MS);
      return;
    }

    if (r.kind === "mock") return; // the interviewer is us, not the call audio
    if (!this.heardCaller) this.utteranceOver(); // drop mic words gathered as a fallback
    this.heardCaller = true;
    this.addSegment("them", text, at);
    this.callerSaid(text);
  }

  /** Something the caller said: answered automatically once it reads as a question. */
  private callerSaid(text: string): void {
    this.pendingThem.push(text);
    clearTimeout(this.questionTimer);
    this.questionTimer = setTimeout(() => this.utteranceOver(), QUESTION_SETTLE_MS);
    const said = this.pendingThem.join(" ");
    if (this.autoAnswer && looksLikeQuestion(said)) void this.answer(said, true);
  }

  private utteranceOver(): void {
    clearTimeout(this.questionTimer);
    this.pendingThem = [];
    this.speculative = null;
  }

  /** "Answer" button / hotkey: answer what the caller said since the last answer. */
  answerNow(): Promise<void> {
    this.utteranceOver();
    const r = this.record;
    if (!r) return Promise.resolve();
    // Without call audio the question was heard on the mic.
    const caller = this.heardCaller ? r.segments.filter((s) => s.speaker === "them") : r.segments;
    const fresh = caller.filter((s) => s.id > this.answeredUpTo);
    const question = fresh.length ? fresh.map((s) => s.text).join(" ") : (caller.at(-1)?.text ?? "");
    if (!question) {
      this.emitError("answer", "", "Nothing to answer yet: the caller has not said anything.");
      return Promise.resolve();
    }
    return this.answer(question, false);
  }

  async screenshot(): Promise<void> {
    let image: string;
    try {
      image = await this.deps.captureScreen();
    } catch (err) {
      this.emitError("screenshot", "Screenshot", (err as Error).message);
      return;
    }
    await this.run("screenshot", "Screenshot", prompts.screenshot(this.transcript(LIVE_TRANSCRIPT_CHARS), image), false, "medium");
  }

  sendMessage(text: string): Promise<void> {
    return this.run("chat", text, prompts.chat(this.transcript(LIVE_TRANSCRIPT_CHARS), text), false, this.deps.settings().liveEffort);
  }

  cancel(): void {
    for (const ctrl of this.inflight) ctrl.abort();
  }

  speakingDone(): void {
    clearTimeout(this.speakTimer);
    // Reported by the window and by the fallback timer: only the first counts.
    if (!this.speaking) return;
    this.speaking = false;
    this.speakUntil = Date.now();
  }

  /** Stops listening and returns the record; notes are written afterwards by the caller. */
  async end(): Promise<SessionRecord | null> {
    const r = this.record;
    if (!r || !this.active) return null;
    await this.deps.transcriber.flush();
    await new Promise((res) => setTimeout(res, ECHO_HOLD_MS + 100));
    clearTimeout(this.questionTimer);
    clearTimeout(this.turnTimer);
    clearTimeout(this.speakTimer);
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.cancel();
    this.interviewerCtrl?.abort();
    r.state = "ended";
    r.endedAt = Date.now();
    r.durationMs = r.endedAt - (r.startedAt ?? r.endedAt);
    this.deps.store.save(r);
    this.record = null;
    return r;
  }

  transcript(maxChars = Infinity): string {
    const r = this.record;
    return r ? formatTranscript(r, maxChars) : "";
  }

  // ---- internals ---------------------------------------------------------------

  private addSegment(speaker: Speaker, text: string, at = Date.now()): void {
    const r = this.record!;
    const seg = { id: this.nextSegment++, speaker, text, at };
    // Keep the transcript in spoken order: "me" segments arrive late (they
    // are held for the echo check and decoded after the caller's).
    let i = r.segments.length;
    while (i > 0 && r.segments[i - 1].at > at) i--;
    r.segments.splice(i, 0, seg);
    this.deps.send("segment", seg);
    this.touch();
  }

  /** Saves the live record soon. Batched: every save rewrites the whole file. */
  private touch(): void {
    this.saveTimer ??= setTimeout(() => {
      this.saveTimer = undefined;
      if (this.record && this.active) this.deps.store.save(this.record);
    }, SAVE_EVERY_MS);
  }

  private answer(question: string, auto: boolean): Promise<void> {
    this.answeredUpTo = this.nextSegment - 1;
    return this.run("answer", question, prompts.answer(this.transcript(LIVE_TRANSCRIPT_CHARS), question), auto, this.deps.settings().liveEffort);
  }

  private async run(kind: AnswerKind, question: string, prompt: Prompt, auto: boolean, effort: Effort): Promise<void> {
    const r = this.record;
    if (!r) return;
    if (auto) {
      // Question detection is a guess, so an auto answer never stops an answer
      // the user may be reading. It only replaces its own earlier attempt at
      // the same utterance, which then disappears from the window.
      const earlier = this.speculative;
      if (earlier && this.inflight.has(earlier)) {
        this.superseded.add(earlier);
        earlier.abort();
      }
    } else {
      // Something the user asked for replaces whatever is being answered.
      this.cancel();
    }
    const ctrl = new AbortController();
    this.inflight.add(ctrl);
    if (auto) this.speculative = ctrl;
    await this.stream(kind, question, auto, ctrl, systemPrompt(r), prompt, effort);
    this.inflight.delete(ctrl);
  }

  private scheduleInterviewerTurn(delay = MOCK_ANSWER_PAUSE_MS): void {
    clearTimeout(this.turnTimer);
    this.turnTimer = setTimeout(() => {
      // The pause is counted from the last finished sentence, but the candidate may already be
      // saying the next one, or it may still be decoding: then the answer is not over yet.
      if (this.deps.transcriber.isSpeaking?.("me") || this.pendingMe > 0) return this.scheduleInterviewerTurn(500);
      if (this.active && this.answerSinceTurn && !this.speaking && !this.interviewerBusy) void this.interviewerTurn();
    }, MOCK_ANSWER_PAUSE_MS);
  }

  private async interviewerTurn(): Promise<void> {
    const r = this.record;
    if (!r) return;
    const total = this.deps.settings().mockQuestions;
    if (this.asked > total) return; // closing line already said
    this.interviewerBusy = true;
    this.answerSinceTurn = false;
    const ctrl = new AbortController();
    this.interviewerCtrl = ctrl;
    const text = await this.stream(
      "interviewer",
      "",
      false,
      ctrl,
      interviewerPrompt(r),
      prompts.interviewerTurn(this.transcript(LIVE_TRANSCRIPT_CHARS), this.asked, total),
      "low",
    );
    this.interviewerBusy = false;
    if (this.interviewerCtrl === ctrl) this.interviewerCtrl = null;
    if (!text || !this.active) return;
    this.asked++;
    this.addSegment("them", text);
    this.speaking = true;
    this.speakUntil = Infinity;
    this.deps.send("speak", text);
    clearTimeout(this.speakTimer);
    this.speakTimer = setTimeout(() => this.speakingDone(), text.split(/\s+/).length * SPEAK_MS_PER_WORD + SPEAK_GRACE_MS);
  }

  /** Streams one model reply to the live window and records it. Resolves to the text ("" on failure). */
  private async stream(kind: AnswerKind, question: string, auto: boolean, ctrl: AbortController, system: string, prompt: Prompt, effort: Effort): Promise<string> {
    const r = this.record!;
    const provider = this.deps.provider();
    const base = { id: this.nextAnswer++, kind, question, auto, at: Date.now() };
    const emit = (ev: Partial<AnswerEvent>) => this.deps.send("answer", { ...base, ...ev });
    emit({});
    if (!provider.ready()) {
      emit({ done: true, error: provider.notReadyMessage });
      return "";
    }
    try {
      const text = await provider.stream({
        system,
        context: this.context,
        prompt,
        model: r.model,
        effort,
        maxTokens: 16000,
        signal: ctrl.signal,
        onText: (delta) => emit({ delta }),
      });
      if (r.state === "live") {
        r.answers.push({ id: base.id, kind, question, text, auto, at: base.at });
        this.touch();
      }
      emit({ done: true });
      return text;
    } catch (err) {
      if (this.superseded.has(ctrl)) emit({ done: true, superseded: true });
      else emit({ done: true, error: ctrl.signal.aborted ? "Stopped." : provider.describeError(err) });
      return "";
    }
  }

  private emitError(kind: AnswerKind, question: string, error: string): void {
    this.deps.send("answer", { id: this.nextAnswer++, kind, question, auto: false, at: Date.now(), done: true, error });
  }
}

export function formatTranscript(r: SessionRecord, maxChars = Infinity): string {
  const them = r.kind === "mock" ? "Interviewer" : "Caller";
  const lines: string[] = [];
  let size = 0;
  for (let i = r.segments.length - 1; i >= 0; i--) {
    const s = r.segments[i];
    const line = `${s.speaker === "me" ? "Me" : them}: ${s.text}`;
    if (size + line.length > maxChars && lines.length) break;
    lines.unshift(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}

/**
 * Writes AI notes (and interview feedback) for an ended session. Existing text is
 * kept when it cannot be replaced. Resolves to what went wrong, or null.
 */
export async function writeNotes(r: SessionRecord, deps: Pick<LiveDeps, "provider" | "notesModel" | "docs" | "store" | "sessionsChanged">): Promise<string | null> {
  const provider = deps.provider();
  let error: string | null = null;
  r.generating = true;
  deps.store.save(r);
  deps.sessionsChanged();
  const transcript = formatTranscript(r);
  const context = buildContext(r, deps.docs);
  const ask = async (prompt: Prompt, previous: string) => {
    try {
      return await provider.stream({ system: reviewPrompt(r), context, prompt, model: deps.notesModel() || r.model, effort: "medium", maxTokens: 32000, signal: new AbortController().signal });
    } catch (err) {
      error = provider.describeError(err);
      return previous || `*Could not write this: ${error}*`;
    }
  };

  if (!r.segments.length && r.notes) {
    // Transcript was not saved: keep the notes written when the call ended.
  } else if (!r.segments.length) {
    r.notes = "*Nothing was transcribed during this call.*";
  } else if (!provider.ready()) {
    error = provider.notReadyMessage;
    r.notes ||= `*${error}*`;
  } else {
    const [notes, feedback] = await Promise.all([ask(prompts.notes(r, transcript), r.notes), r.mode === "interview" ? ask(prompts.feedback(transcript), r.feedback) : Promise.resolve("")]);
    r.notes = notes;
    r.feedback = feedback;
  }
  // "Save transcript" off: keep the notes, drop what was said.
  if (!r.saveTranscript) {
    r.segments = [];
    r.answers = [];
  }
  r.generating = false;
  // Deleted while the notes were being written: do not write the file back.
  if (deps.store.get(r.id) !== r) return error;
  deps.store.save(r);
  deps.sessionsChanged();
  return error;
}
