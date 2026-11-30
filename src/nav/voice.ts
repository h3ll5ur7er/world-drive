/**
 * Spoken guidance via the Web Speech API. Never queues: each announcement
 * cancels whatever is still being said (stale instructions are worse than none).
 */

export class Voice {
  private synth: SpeechSynthesis | null = null;
  private voice: SpeechSynthesisVoice | null = null;
  private onVoices = (): void => this.pickVoice();

  constructor() {
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined') {
        this.synth = window.speechSynthesis;
        this.pickVoice();
        this.synth.addEventListener?.('voiceschanged', this.onVoices);
      }
    } catch {
      this.synth = null;
    }
  }

  get available(): boolean {
    return !!this.synth;
  }

  private pickVoice(): void {
    const s = this.synth;
    if (!s) return;
    let list: SpeechSynthesisVoice[] = [];
    try {
      list = s.getVoices();
    } catch {
      return;
    }
    const en = list.filter((v) => /^en([-_]|$)/i.test(v.lang));
    const score = (v: SpeechSynthesisVoice) => (/en[-_](GB|US)/i.test(v.lang) ? 2 : 0) + (v.localService ? 1 : 0) + (v.default ? 0.5 : 0);
    en.sort((a, b) => score(b) - score(a));
    this.voice = en[0] ?? null;
  }

  speak(text: string): void {
    const s = this.synth;
    if (!s || !text) return;
    try {
      s.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = this.voice?.lang ?? 'en-GB';
      if (this.voice) u.voice = this.voice;
      u.rate = 1.02;
      u.volume = 1;
      s.speak(u);
    } catch {
      /* ignore: speech is best effort */
    }
  }

  cancel(): void {
    try {
      this.synth?.cancel();
    } catch {
      /* ignore */
    }
  }

  dispose(): void {
    this.cancel();
    try {
      this.synth?.removeEventListener?.('voiceschanged', this.onVoices);
    } catch {
      /* ignore */
    }
    this.synth = null;
  }
}
