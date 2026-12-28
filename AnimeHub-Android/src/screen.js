// ملء الشاشة على Android: نخفي شريط الإشعارات ونقفل الاتجاه، ونعيدهما عند الخروج.
import { StatusBar } from '@capacitor/status-bar';
import { ScreenOrientation } from '@capacitor/screen-orientation';

// على المتصفح هذه الإضافات غير متاحة: نتجاهل الخطأ.
const quietly = task => Promise.resolve().then(task).catch(() => {});
let landscape = true;

export function rotate() {
  landscape = !landscape;
  return quietly(() => ScreenOrientation.lock({ orientation: landscape ? 'landscape' : 'portrait' }));
}

export function watchFullscreen(doc = document) {
  doc.addEventListener('fullscreenchange', () => {
    if (doc.fullscreenElement) {
      landscape = true;
      quietly(() => StatusBar.hide());
      quietly(() => ScreenOrientation.lock({ orientation: 'landscape' }));
    } else {
      quietly(() => ScreenOrientation.unlock());
      quietly(() => StatusBar.show());
    }
  });
}
