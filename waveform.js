import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SAMPLE_RATE = 8000;
const SAMPLES_PER_CHUNK = 320; // 40ms @ 8kHz -> ~25 FPS
const BYTES_PER_CHUNK = SAMPLES_PER_CHUNK * 2; // s16le mono
const BAND_FREQS = [110, 260, 520, 1050, 2000, 3300];
const BAR_COUNT = BAND_FREQS.length;

// Precomputed Goertzel coefficients and Hann window for SAMPLES_PER_CHUNK
const HANN_WINDOW = new Float64Array(SAMPLES_PER_CHUNK);
for (let i = 0; i < SAMPLES_PER_CHUNK; i++)
    HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (SAMPLES_PER_CHUNK - 1)));

const GOERTZEL_COEFFS = BAND_FREQS.map(freq => {
    const k = Math.round((SAMPLES_PER_CHUNK * freq) / SAMPLE_RATE);
    const omega = (2 * Math.PI * k) / SAMPLES_PER_CHUNK;
    return 2 * Math.cos(omega);
});

export class AudioWaveformMonitor {
    constructor(onLevels) {
        this._onLevels = onLevels;
        this._running = false;
        this._levels = new Array(BAR_COUNT).fill(0);
        this._proc = null;
        this._stdout = null;
        this._cancellable = null;
        this._fallbackTimerId = 0;
        this._fallbackPhase = 0;
        this._gotRealData = false;
    }

    get levels() {
        return this._levels;
    }

    start() {
        if (this._running)
            return;
        this._running = true;
        this._gotRealData = false;

        if (!this._startCaptureProcess())
            this._startFallbackAnimation();
    }

    stop() {
        this._running = false;
        this._stopCaptureProcess();
        this._stopFallbackAnimation();
        this._levels.fill(0);
        this._onLevels?.(this._levels);
    }

    destroy() {
        this.stop();
        this._onLevels = null;
    }

    _buildCaptureCommand() {
        const pwCat = GLib.find_program_in_path('pw-cat');
        if (pwCat) {
            return [
                pwCat,
                '--record',
                '--raw',
                '--format', 's16le',
                '--rate', String(SAMPLE_RATE),
                '--channels', '1',
                '--latency', '40ms',
                '-P', '{ stream.capture.sink=true, node.passive=true }',
                '-',
            ];
        }

        const parec = GLib.find_program_in_path('parec');
        if (parec) {
            return [
                parec,
                '--raw',
                '--format=s16le',
                `--rate=${SAMPLE_RATE}`,
                '--channels=1',
                '--latency-msec=40',
                '--client-name=Pilly',
                '-d', '@DEFAULT_MONITOR@',
            ];
        }

        return null;
    }

    _startCaptureProcess() {
        const argv = this._buildCaptureCommand();
        if (!argv)
            return false;

        try {
            this._cancellable = new Gio.Cancellable();
            this._proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._stdout = this._proc.get_stdout_pipe();
            this._readNextChunk();
            return true;
        } catch (e) {
            console.error(`[Pilly] Audio capture failed to start: ${e.message}`);
            this._stopCaptureProcess();
            return false;
        }
    }

    _stopCaptureProcess() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._stdout) {
            try {
                this._stdout.close(null);
            } catch {
                // Ignore close errors during teardown
            }
            this._stdout = null;
        }

        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch {
                // Ignore if already exited
            }
            this._proc = null;
        }
    }

    _readNextChunk() {
        if (!this._running || !this._stdout || !this._cancellable)
            return;

        const stdout = this._stdout;
        const cancellable = this._cancellable;

        stdout.read_bytes_async(BYTES_PER_CHUNK, GLib.PRIORITY_DEFAULT, cancellable, (stream, res) => {
            let bytes;
            try {
                bytes = stream.read_bytes_finish(res);
            } catch (e) {
                if (this._running && !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    this._stopCaptureProcess();
                    this._startFallbackAnimation();
                }
                return;
            }

            if (!this._running || stream !== this._stdout)
                return;

            const size = bytes?.get_size() ?? 0;
            if (size === 0) {
                // Capture process exited unexpectedly -> fall back gracefully
                this._stopCaptureProcess();
                if (this._running)
                    this._startFallbackAnimation();
                return;
            }

            this._gotRealData = true;
            this._processPcmBytes(bytes);
            this._readNextChunk();
        });
    }

    _processPcmBytes(bytes) {
        const raw = bytes.get_data();
        if (!raw || raw.byteLength < 4)
            return;

        const sampleCount = Math.min(SAMPLES_PER_CHUNK, Math.floor(raw.byteLength / 2));
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

        // Normalize int16 samples to [-1, 1] and apply Hann window
        const samples = new Float64Array(sampleCount);
        let sumSq = 0;
        for (let i = 0; i < sampleCount; i++) {
            const s = view.getInt16(i * 2, true) / 32768.0;
            sumSq += s * s;
            samples[i] = s * HANN_WINDOW[i];
        }
        const rms = Math.sqrt(sumSq / sampleCount);

        // Compute 6-band Goertzel magnitudes
        for (let b = 0; b < BAR_COUNT; b++) {
            const coeff = GOERTZEL_COEFFS[b];
            let s0 = 0;
            let s1 = 0;
            let s2 = 0;
            for (let i = 0; i < sampleCount; i++) {
                s0 = samples[i] + coeff * s1 - s2;
                s2 = s1;
                s1 = s0;
            }
            const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
            const mag = Math.sqrt(power) / (sampleCount * 0.5);

            // Slight treble lift + log compression for lively musical response
            const boost = 1 + b * 0.45;
            const energy = mag * boost + rms * 0.35;
            const target = Math.max(0, Math.min(1, Math.log1p(energy * 26) / Math.log1p(26)));

            const prev = this._levels[b];
            const alpha = target > prev ? 0.65 : 0.24;
            this._levels[b] = prev + (target - prev) * alpha;
        }

        this._onLevels?.(this._levels);
    }

    _startFallbackAnimation() {
        if (this._fallbackTimerId || !this._running)
            return;

        this._fallbackTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 65, () => {
            if (!this._running) {
                this._fallbackTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._fallbackPhase += 0.28;
            for (let b = 0; b < BAR_COUNT; b++) {
                const wave =
                    0.45 +
                    0.32 * Math.sin(this._fallbackPhase * (1.1 + b * 0.23) + b * 1.3) +
                    0.18 * Math.cos(this._fallbackPhase * 0.7 - b * 0.9);
                this._levels[b] = Math.max(0.1, Math.min(1, wave));
            }
            this._onLevels?.(this._levels);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopFallbackAnimation() {
        if (this._fallbackTimerId) {
            GLib.Source.remove(this._fallbackTimerId);
            this._fallbackTimerId = 0;
        }
    }
}
