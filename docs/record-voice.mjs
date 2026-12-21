export async function startVoiceNote() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = () => stream.getTracks().forEach(track => track.stop());
  try {
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.ondataavailable = event => chunks.push(event.data);
    const finished = new Promise((resolve, reject) => {
      recorder.onstop = () => {
        release();
        resolve(new Blob(chunks, { type: recorder.mimeType }));
      };
      recorder.onerror = event => {
        release();
        reject(event.error ?? new Error('Recording failed'));
      };
    });
    recorder.start();
    const timer = setTimeout(() => {
      if (recorder.state === 'recording') recorder.stop();
    }, 600_000);
    return async () => {
      clearTimeout(timer);
      if (recorder.state === 'recording') recorder.stop();
      const clip = await finished;
      const decoded = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await clip.arrayBuffer());
      return encodeWav(decoded);
    };
  } catch (error) {
    release();
    throw error;
  }
}

export function encodeWav(audio) {
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const size = audio.length * 2;
  const bytes = new Uint8Array(44 + size);
  const view = new DataView(bytes.buffer);
  const tag = (offset, text) => bytes.set(new TextEncoder().encode(text), offset);
  tag(0, 'RIFF');
  view.setUint32(4, size + 36, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, size, true);
  for (let i = 0; i < audio.length; i++) {
    const mono = channels.reduce((sum, samples) => sum + samples[i], 0) / channels.length;
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, mono)) * 32767), true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}
