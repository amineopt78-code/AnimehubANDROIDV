import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { linkSignals } from './net.js';
import { decodeSubtitle, detectFormat, toVtt } from './subtitle-format.js';

const asset = path => new URL('./' + path, document.baseURI).href;
let octopusScript = null;

function loadOctopus() {
  octopusScript ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = asset('libass/subtitles-octopus.js');
    script.onload = () => window.SubtitlesOctopus ? resolve(window.SubtitlesOctopus) : reject(new Error('محرك ASS غير متاح'));
    script.onerror = () => { octopusScript = null; script.remove(); reject(new Error('تعذر تحميل محرك ASS')); };
    document.head.appendChild(script);
  });
  return octopusScript;
}

/** ينزّل ملف الترجمة ويعيد نصه. */
export async function fetchSubtitle(track) {
  return track.content || decodeSubtitle(await download(track));
}

async function download(track) {
  // على Android يمر الطلب عبر الشبكة الأصلية: لا قيود CORS، وتُرسل ترويسات المزود.
  if (Capacitor.isNativePlatform() && !/^(blob|data):/.test(track.url)) {
    const response = await CapacitorHttp.get({
      url: track.url, headers: track.headers || {}, responseType: 'arraybuffer', connectTimeout: 15000, readTimeout: 15000
    });
    if (response.status < 200 || response.status >= 300) throw new Error('HTTP ' + response.status);
    return Uint8Array.from(atob(String(response.data).replace(/\s/g, '')), c => c.charCodeAt(0));
  }
  const link = linkSignals(null, 15000);
  try {
    const response = await fetch(track.url, { cache: 'no-store', headers: track.headers || {}, signal: link.signal });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (link.timedOut()) throw new Error('انتهت المهلة');
    throw error;
  } finally {
    link.done();
  }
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
  }

  /** يعيد false إذا حلّ طلب أحدث محل هذا الطلب. */
  async function load(track) {
    clearCurrent();
    const current = generation;
    if (!track?.url && !track?.content) throw new Error('رابط الترجمة غير صالح');
    let content;
    try {
      content = await fetchSubtitle(track);
    } catch (error) {
      if (current !== generation) return false;
      throw new Error('تعذر تنزيل ملف الترجمة: ' + error.message);
    }
    if (current !== generation) return false;

    if (detectFormat(content, track.format) === 'ass') {
      const SubtitlesOctopus = await loadOctopus();
      if (current !== generation) return false;
      canvas.style.display = enabled ? 'block' : 'none';
      assRenderer = new SubtitlesOctopus({
        video,
        canvas,
        subContent: content,
        renderMode: 'wasm-blend',
        workerUrl: asset('libass/subtitles-octopus-worker.js'),
        legacyWorkerUrl: asset('libass/subtitles-octopus-worker-legacy.js'),
        fonts: [asset('fonts/fallback-arabic.ttf')],
        fallbackFont: asset('fonts/fallback-arabic.ttf'),
        onError: error => console.error('ASS renderer error:', error)
      });
      return true;
    }

    blobUrl = URL.createObjectURL(new Blob([toVtt(content)], { type: 'text/vtt;charset=utf-8' }));
    nativeTrack = document.createElement('track');
    nativeTrack.kind = 'subtitles';
    nativeTrack.label = track.label || 'Subtitles';
    nativeTrack.srclang = track.language || 'und';
    nativeTrack.src = blobUrl;
    nativeTrack.default = true;
    video.appendChild(nativeTrack);
    nativeTrack.track.mode = enabled ? 'showing' : 'disabled';
    return true;
  }

  function setEnabled(value) {
    enabled = Boolean(value);
    if (assRenderer) canvas.style.display = enabled ? 'block' : 'none';
    if (nativeTrack) nativeTrack.track.mode = enabled ? 'showing' : 'disabled';
  }

  return { load, setEnabled, dispose: clearCurrent };
}
