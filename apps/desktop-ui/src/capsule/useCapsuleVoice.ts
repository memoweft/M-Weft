import { useCallback, useEffect, useRef, useState } from 'react';
import { postSpeechTranscribe, postVoiceSynthesize } from '../api/client';
import {
  encodeWavBase64,
  isStopVoiceCommand,
  loadVoiceDevicePrefs,
  looksIncompleteSpeech,
} from '../shared/audio';

interface ActiveRecorder {
  isContinuous: boolean;
  stream: MediaStream;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  sink: GainNode;
  chunks: Float32Array[];
  sampleRate: number;
  speechDetected: boolean;
  lastSpeechAt: number;
  liveText: string;
  stopped: boolean;
  partialTimer: ReturnType<typeof setInterval> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
}

export interface UseCapsuleVoiceOptions {
  readonly sessionId: string | null;
  readonly running: boolean;
  readonly expanded: boolean;
  readonly pinned: boolean;
  readonly onExpand: () => void;
  readonly onPin: () => void;
  readonly onToast: (msg: string) => void;
  readonly onDraftChange: (text: string) => void;
  readonly onUserPreview: (text: string) => void;
  readonly onSubmitText: (text: string) => Promise<void>;
  readonly onCancelRun: () => Promise<void>;
  readonly onFocusInput: () => void;
}

export function useCapsuleVoice(opts: UseCapsuleVoiceOptions) {
  const [listening, setListening] = useState(false);
  const [continuousVoice, setContinuousVoice] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState('正在聆听你的语音指令…');

  const optsRef = useRef(opts);
  optsRef.current = opts;
  const continuousRef = useRef(false);
  const speakingRef = useRef(false);
  const recorderRef = useRef<ActiveRecorder | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsUrlRef = useRef<string | null>(null);

  const stopTts = useCallback(() => {
    try {
      const audio = ttsAudioRef.current;
      if (audio) {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        ttsAudioRef.current = null;
      }
      if (ttsUrlRef.current) {
        URL.revokeObjectURL(ttsUrlRef.current);
        ttsUrlRef.current = null;
      }
      window.speechSynthesis?.cancel();
    } catch {
      /* ignore audio cleanup errors */
    }
    speakingRef.current = false;
  }, []);

  const startSessionRef = useRef<(isContinuous: boolean) => Promise<boolean>>(async () => false);

  const scheduleRestart = useCallback((delayMs = 280) => {
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    if (!continuousRef.current || speakingRef.current) return;
    restartTimerRef.current = setTimeout(() => {
      if (continuousRef.current && !recorderRef.current && !speakingRef.current) {
        void startSessionRef.current(true);
      }
    }, delayMs);
  }, []);

  const transcribeChunks = useCallback(
    async (
      chunks: Float32Array[],
      sampleRate: number,
      wasContinuous: boolean,
      shouldAutoSend: boolean,
    ) => {
      const audioBase64 = encodeWavBase64(chunks, sampleRate);
      if (!audioBase64) return;
      setVoiceTranscript('正在校对识别文字…');
      const data = await postSpeechTranscribe({
        audioBase64,
        language: 'zh',
        continuous: wasContinuous,
        partial: false,
        llmPolish: true,
        sessionId: optsRef.current.sessionId ?? '',
      });
      const text = String(data?.text ?? '').trim();
      if (text) {
        setVoiceTranscript(`「${text}」`);
        optsRef.current.onDraftChange(text);
        optsRef.current.onUserPreview(text);
        if (optsRef.current.running && isStopVoiceCommand(text)) {
          optsRef.current.onDraftChange('');
          await optsRef.current.onCancelRun();
        } else if (shouldAutoSend) {
          await optsRef.current.onSubmitText(text);
          setVoiceTranscript('正在聆听你的语音指令…');
        } else {
          optsRef.current.onFocusInput();
          optsRef.current.onToast('已校对文字，确认无误后按回车或点发送');
        }
      } else if (!wasContinuous) {
        optsRef.current.onToast('未识别到清晰人声，请靠近麦克风再试一次');
      }
    },
    [],
  );

  const stopVoice = useCallback(
    (autoSend = false, stopContinuous = true, discard = false) => {
      if (restartTimerRef.current) {
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      if (stopContinuous) {
        continuousRef.current = false;
        setContinuousVoice(false);
      }
      const rec = recorderRef.current;
      recorderRef.current = null;
      if (!rec) {
        setListening(false);
        return;
      }
      if (rec.maxTimer) clearTimeout(rec.maxTimer);
      if (rec.partialTimer) clearInterval(rec.partialTimer);
      rec.stopped = true;
      try { rec.processor.disconnect(); } catch { /* ignore */ }
      try { rec.sourceNode.disconnect(); } catch { /* ignore */ }
      try { rec.sink.disconnect(); } catch { /* ignore */ }
      try { rec.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
      try { void rec.audioCtx.close(); } catch { /* ignore */ }

      setListening(false);
      if (!discard && rec.speechDetected && rec.chunks.length > 0 && (autoSend || !rec.isContinuous)) {
        void transcribeChunks(rec.chunks, rec.sampleRate, rec.isContinuous, autoSend).finally(() => {
          if (continuousRef.current && !speakingRef.current) {
            setListening(true);
            scheduleRestart(300);
          }
        });
      } else if (continuousRef.current && !speakingRef.current) {
        setListening(true);
        scheduleRestart(300);
      }
    },
    [scheduleRestart, transcribeChunks],
  );

  const startRecognitionSession = useCallback(
    async (isContinuous: boolean): Promise<boolean> => {
      if (!navigator.mediaDevices?.getUserMedia) {
        continuousRef.current = false;
        setContinuousVoice(false);
        setListening(false);
        if (!optsRef.current.expanded) optsRef.current.onExpand();
        optsRef.current.onFocusInput();
        optsRef.current.onToast('当前环境无法访问麦克风，请直接文字输入');
        return false;
      }
      setVoiceTranscript(isContinuous ? '常开聆听中 · 直接说话' : '聆听中 · 说完点发送或再点麦克风');
      try {
        const devPrefs = loadVoiceDevicePrefs();
        const audioConstraints: MediaTrackConstraints = {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(devPrefs.inputDeviceId ? { deviceId: { ideal: devPrefs.inputDeviceId } } : {}),
        };
        const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') {
          try { await audioCtx.resume(); } catch { /* ignore */ }
        }
        const sourceNode = audioCtx.createMediaStreamSource(stream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        const sink = audioCtx.createGain();
        sink.gain.value = 0;

        let partialBusy = false;
        let lastPartialChunks = 0;
        const rec: ActiveRecorder = {
          isContinuous,
          stream,
          audioCtx,
          sourceNode,
          processor,
          sink,
          chunks: [],
          sampleRate: audioCtx.sampleRate || 48000,
          speechDetected: false,
          lastSpeechAt: 0,
          liveText: '',
          stopped: false,
          partialTimer: null,
          maxTimer: null,
        };

        rec.partialTimer = setInterval(() => {
          if (rec.stopped || recorderRef.current !== rec || partialBusy || !rec.speechDetected) return;
          if (rec.chunks.length <= lastPartialChunks + 3) return;
          lastPartialChunks = rec.chunks.length;
          const b64 = encodeWavBase64(rec.chunks.slice(), rec.sampleRate);
          if (!b64) return;
          partialBusy = true;
          void postSpeechTranscribe({
            audioBase64: b64,
            language: 'zh',
            partial: true,
            llmPolish: false,
          })
            .then((data) => {
              if (rec.stopped || recorderRef.current !== rec) return;
              const live = String(data?.text ?? '').trim();
              if (live) {
                rec.liveText = live;
                setVoiceTranscript(`「${live}」`);
                optsRef.current.onDraftChange(live);
                if (isContinuous && optsRef.current.running && isStopVoiceCommand(live)) {
                  stopVoice(false, false);
                  optsRef.current.onDraftChange('');
                  void optsRef.current.onCancelRun();
                }
              }
            })
            .finally(() => {
              partialBusy = false;
            });
        }, 950);

        processor.onaudioprocess = (ev) => {
          if (recorderRef.current !== rec) return;
          const ch = ev.inputBuffer.getChannelData(0);
          const copy = new Float32Array(ch);
          rec.chunks.push(copy);
          let sumSq = 0;
          for (let i = 0; i < copy.length; i += 2) {
            const v = copy[i] ?? 0;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / (copy.length / 2));
          const now = Date.now();
          if (rms >= 0.006) {
            rec.speechDetected = true;
            rec.lastSpeechAt = now;
          } else if (isContinuous && rec.speechDetected) {
            const incomplete = looksIncompleteSpeech(rec.liveText);
            const silenceLimitMs = incomplete ? 4400 : 2300;
            const silentFor = now - rec.lastSpeechAt;
            if (silentFor >= silenceLimitMs) {
              stopVoice(true, false);
              return;
            }
            if (silentFor >= 1200 && rec.liveText) {
              setVoiceTranscript(
                incomplete ? `「${rec.liveText}」…` : `「${rec.liveText}」 · 即将发送`,
              );
            }
          } else if (!rec.speechDetected && rec.chunks.length > 80) {
            rec.chunks.splice(0, rec.chunks.length - 16);
          }
        };

        sourceNode.connect(processor);
        processor.connect(sink);
        sink.connect(audioCtx.destination);
        rec.maxTimer = setTimeout(() => {
          if (recorderRef.current === rec) {
            stopVoice(isContinuous && rec.speechDetected, !isContinuous);
          }
        }, 45000);
        recorderRef.current = rec;
        setListening(true);
        return true;
      } catch (err) {
        continuousRef.current = false;
        setContinuousVoice(false);
        setListening(false);
        const name = (err as { name?: string } | null)?.name;
        optsRef.current.onToast(
          name === 'NotAllowedError'
            ? '请允许麦克风权限后再使用语音'
            : '无法打开麦克风，请在「设置 → 语音与朗读」选择蓝牙耳机',
        );
        optsRef.current.onFocusInput();
        return false;
      }
    },
    [stopVoice],
  );

  startSessionRef.current = startRecognitionSession;

  const speakReply = useCallback(
    async (text: string) => {
      const short = text.trim().slice(0, 220);
      if (!short) return;
      stopTts();
      speakingRef.current = true;
      if (recorderRef.current) stopVoice(false, false, true);
      const finishSpeak = () => {
        speakingRef.current = false;
        if (continuousRef.current) scheduleRestart(320);
      };
      const data = await postVoiceSynthesize(short);
      if (data?.audioBase64) {
        try {
          const bin = atob(data.audioBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          const blob = new Blob([bytes], { type: data.contentType || 'audio/mpeg' });
          const url = URL.createObjectURL(blob);
          ttsUrlRef.current = url;
          const audio = new Audio(url);
          ttsAudioRef.current = audio;
          const devPrefs = loadVoiceDevicePrefs();
          const sinkAudio = audio as HTMLAudioElement & {
            setSinkId?: (deviceId: string) => Promise<void>;
          };
          if (devPrefs.outputDeviceId && typeof sinkAudio.setSinkId === 'function') {
            try { await sinkAudio.setSinkId(devPrefs.outputDeviceId); } catch { /* ignore */ }
          }
          audio.onended = audio.onerror = () => {
            if (ttsUrlRef.current === url) {
              URL.revokeObjectURL(url);
              ttsUrlRef.current = null;
            }
            if (ttsAudioRef.current === audio) ttsAudioRef.current = null;
            finishSpeak();
          };
          await audio.play();
          return;
        } catch {
          /* fall back to Web Speech */
        }
      }
      if (!window.speechSynthesis) {
        finishSpeak();
        return;
      }
      try {
        const utter = new SpeechSynthesisUtterance(short);
        utter.lang = 'zh-CN';
        utter.rate = 1.04;
        const voices = window.speechSynthesis.getVoices?.() ?? [];
        const natural =
          voices.find(
            (v) => /zh/i.test(v.lang) && /natural|online/i.test(v.name) && /xiaoxiao|xiaoyi/i.test(v.name),
          ) ?? voices.find((v) => /zh/i.test(v.lang) && /natural|online/i.test(v.name));
        if (natural) utter.voice = natural;
        utter.onend = utter.onerror = finishSpeak;
        window.speechSynthesis.speak(utter);
      } catch {
        finishSpeak();
      }
    },
    [scheduleRestart, stopTts, stopVoice],
  );

  const toggleVoice = useCallback(async () => {
    if (listening || continuousRef.current) {
      stopVoice(false, true);
      return;
    }
    if (!optsRef.current.expanded) optsRef.current.onExpand();
    await startRecognitionSession(false);
  }, [listening, startRecognitionSession, stopVoice]);

  const toggleContinuousVoice = useCallback(async () => {
    if (continuousRef.current) {
      stopVoice(false, true);
      optsRef.current.onToast('已关闭实时常开语音监听');
      return;
    }
    if (listening) stopVoice(false, true);
    continuousRef.current = true;
    setContinuousVoice(true);
    if (!optsRef.current.pinned) optsRef.current.onPin();
    if (!optsRef.current.expanded) optsRef.current.onExpand();
    const ok = await startRecognitionSession(true);
    if (ok) optsRef.current.onToast('已开启实时常开监听，直接对着耳机说话即可');
  }, [listening, startRecognitionSession, stopVoice]);

  const toggleTts = useCallback(() => {
    setTtsEnabled((prev) => {
      const next = !prev;
      if (!next) stopTts();
      optsRef.current.onToast(next ? '已开启语音播报回复' : '已关闭语音播报');
      return next;
    });
  }, [stopTts]);

  useEffect(() => {
    return () => {
      stopVoice(false, true, true);
      stopTts();
    };
  }, [stopTts, stopVoice]);

  return {
    listening,
    continuousVoice,
    ttsEnabled,
    voiceTranscript,
    setVoiceTranscript,
    toggleVoice,
    toggleContinuousVoice,
    toggleTts,
    stopVoice,
    speakReply,
  };
}
