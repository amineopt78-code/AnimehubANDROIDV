import SubtitlesOctopus from '@biliblitz/libass-wasm';

function removeNativeTracks(video) {
  video.querySelectorAll('track[data-animehub-subtitle]').forEach(node => node.remove());
}

function toVtt(content, format) {
  let text = String(content || '').replace(/^\uFEFF/, '').replace(/\r/g, '');
  if (format === 'srt') {
    text = text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  }
  return /^WEBVTT/m.test(text) ? text : 'WEBVTT\n\n' + text;
}

export function createSubtitleSession(video, canvas) {
  let assRenderer = null;
  let nativeTrack = null;
  let blobUrl = null;
  let enabled = true;
  let generation = 0;

  function clearCurrent() {
    generation += 1;
    if (assRenderer) {
      try { assRenderer.dispose(); } catch {}
      assRenderer = null;
    }
    if (nativeTrack) {
      try { nativeTrack.track.mode = 'disabled'; } catch {}
      nativeTrack.remove();
      nativeTrack = null;
    }
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
    canvas.style.display = 'none';
    removeNativeTracks(video);
  }

  async function load(track) {
    clearCurrent();
    const currentGeneration = generation;
    if (!track?.url) throw new Error('رابط الترجمة غير صالح');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(track.url, { cache: 'no-store', signal: controller.signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('انتهت مهلة تحميل ملف الترجمة');
      throw new Error('تعذر الاتصال بملف الترجمة: ' + (error?.message || 'خطأ شبكة'));
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error('تعذر تنزيل ملف الترجمة: HTTP ' + response.status);
    const content = await response.text();
    if (currentGeneration !== generation) return;
    const format = String(track.format || '').toLowerCase();

    if (format === 'ass' || format === 'ssa' || /^\s*\[Script Info\]/i.test(content)) {
      canvas.style.display = enabled ? 'block' : 'none';
      assRenderer = new SubtitlesOctopus({
        video,
        canvas,
        subContent: content,
        renderMode: 'wasm-blend',
        onError: error => console.error('ASS renderer error:', error)
      });
      return;
    }

    const vtt = toVtt(content, format);
    blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }));
    nativeTrack = document.createElement('track');
    nativeTrack.kind = 'subtitles';
    nativeTrack.label = track.label || 'Subtitles';
    nativeTrack.srclang = track.language || 'und';
    nativeTrack.src = blobUrl;
    nativeTrack.default = true;
    nativeTrack.dataset.animehubSubtitle = 'true';
    video.appendChild(nativeTrack);
    nativeTrack.track.mode = enabled ? 'showing' : 'disabled';
  }

  function setEnabled(value) {
    enabled = Boolean(value);
    if (assRenderer) canvas.style.display = enabled ? 'block' : 'none';
    if (nativeTrack) nativeTrack.track.mode = enabled ? 'showing' : 'disabled';
  }

  function dispose() {
    clearCurrent();
  }

  return { load, setEnabled, dispose };
}
