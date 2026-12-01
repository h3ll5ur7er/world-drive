/**
 * GPU time per frame via EXT_disjoint_timer_query_webgl2 (desktop Chromium; rarely on Android).
 * Silent no-op when the extension is absent. Results arrive a few frames late (queries are polled).
 */
interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export class GpuTimer {
  /** smoothed GPU ms per frame, NaN until the first result / when unsupported */
  ms = NaN;
  /** last raw result */
  lastMs = NaN;
  readonly supported: boolean;
  private readonly gl: WebGL2RenderingContext | null;
  private readonly ext: TimerExt | null;
  private readonly free: WebGLQuery[] = [];
  private readonly pending: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;

  constructor(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const gl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext ? gl : null;
    let ext: TimerExt | null = null;
    try {
      ext = gl2 ? (gl2.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null) : null;
    } catch {
      ext = null;
    }
    this.gl = gl2;
    this.ext = ext;
    this.supported = !!(gl2 && ext);
  }

  begin(): void {
    const gl = this.gl;
    if (!gl || !this.ext || this.active || this.pending.length >= 6) return;
    const q = this.free.pop() ?? gl.createQuery();
    if (!q) return;
    gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.active = q;
  }

  end(): void {
    const gl = this.gl;
    if (!gl || !this.ext) return;
    if (this.active) {
      gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending.push(this.active);
      this.active = null;
    }
    this.poll();
  }

  private poll(): void {
    const gl = this.gl!;
    const ext = this.ext!;
    const disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT);
    while (this.pending.length) {
      const q = this.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      this.pending.shift();
      this.free.push(q);
      if (disjoint) continue;
      const ms = ns / 1e6;
      this.lastMs = ms;
      this.ms = Number.isNaN(this.ms) ? ms : this.ms + (ms - this.ms) * 0.1;
    }
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.active && this.ext) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    for (const q of [...this.free, ...this.pending]) gl.deleteQuery(q);
    if (this.active) gl.deleteQuery(this.active);
    this.free.length = 0;
    this.pending.length = 0;
    this.active = null;
  }
}
