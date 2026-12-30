import test from 'node:test';
import assert from 'node:assert/strict';
import { isMediaFireUrl, resolveMediaFireUrl } from '../src/mediafire-resolver.js';

test('يتعرف على نطاقات صفحات MediaFire وروابط التنزيل المباشرة فقط', () => {
  assert.equal(isMediaFireUrl('https://www.mediafire.com/file/abc/video'), true);
  assert.equal(isMediaFireUrl('//m.mediafire.com/file/abc/video'), true);
  assert.equal(isMediaFireUrl('https://download123.mediafire.com/abc/video.mp4'), true);
  assert.equal(isMediaFireUrl('https://example.com/file/video'), false);
  assert.equal(isMediaFireUrl('javascript:alert(1)'), false);
});

test('يستخرج رابط التنزيل المباشر من زر التحميل مع فك HTML entities', async () => {
  const direct = 'https://download123.mediafire.com/abc/video.mp4';
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async () => ({
      status: 200,
      url: 'https://www.mediafire.com/file/id/video',
      data: '<a id="downloadButton" href="//download123.mediafire.com/abc/video.mp4?x=1&amp;y=2">Download</a>'
    })
  });
  assert.equal(result, direct + '?x=1&y=2');
});

test('يتبع تحويلاً آمناً ثم يعيد رابط التنزيل', async () => {
  const direct = 'https://download2.mediafire.com/a/b/file.mp4';
  let calls = 0;
  const result = await resolveMediaFireUrl('https://mediafire.com/file/id/video', {
    request: async url => {
      calls += 1;
      if (calls === 1) return { status: 302, url, headers: { location: '/file/id/next' }, data: '' };
      return { status: 200, url, data: '<a href="' + direct + '">Download</a>' };
    }
  });
  assert.equal(result, direct);
  assert.equal(calls, 2);
});

test('يرفض التحويل إلى نطاق خارجي', async () => {
  await assert.rejects(resolveMediaFireUrl('https://mediafire.com/file/id/video', {
    request: async url => ({ status: 302, url, headers: { location: 'https://example.com/steal' }, data: '' })
  }), /غير موثوق|غير صالح/);
});

test('يسمح بست طلبات كحد أقصى عند تتالي تحويلات MediaFire', async () => {
  let calls = 0;
  await assert.rejects(resolveMediaFireUrl('https://mediafire.com/file/id/video', {
    request: async url => {
      calls += 1;
      return { status: 302, url, headers: { location: '/file/id/step-' + calls }, data: '' };
    }
  }), /تجاوز MediaFire/);
  assert.equal(calls, 6);
});

test('يرفض رابطاً غير MediaFire وصفحة بلا رابط تنزيل', async () => {
  await assert.rejects(resolveMediaFireUrl('https://example.com/file'), /غير صالح/);
  await assert.rejects(resolveMediaFireUrl('https://mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: '<html>Download unavailable</html>' })
  }), /لم يُعثر/);
});

test('MediaFire: رابط مشفر base64 في data-scrambled-url', async () => {
  const scrambled = Buffer.from('https://download8.mediafire.com/x/ep.mp4').toString('base64');
  const request = async () => ({ status: 200, url: 'https://www.mediafire.com/file/a/b/file', data: `<a id="downloadButton" href="#" data-scrambled-url="${scrambled}">x</a>` });
  assert.equal(await resolveMediaFireUrl('https://www.mediafire.com/file/a/b/file', { request }), 'https://download8.mediafire.com/x/ep.mp4');
});


test('يستخرج رابط MediaFire من JavaScript مع الشرطات المائلة المهروبة', async () => {
  const html = String.raw`<script>window.file = "https:\/\/download123.mediafire.com\/a\/video.mp4";</script>`;
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: html })
  });
  assert.equal(result, 'https://download123.mediafire.com/a/video.mp4');
});

test('يستخرج رابط MediaFire من JSON باستخدام Unicode slash escapes', async () => {
  const html = String.raw`<script>{"url":"https:\u002f\u002fdownload123.mediafire.com\u002fa\u002fvideo.mp4"}</script>`;
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: html })
  });
  assert.equal(result, 'https://download123.mediafire.com/a/video.mp4');
});

test('يستخرج رابط MediaFire المخزن بصيغة URL-encoded', async () => {
  const html = 'https%3A%2F%2Fdownload123%2Emediafire%2Ecom%2Fa%2Fvideo.mp4';
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: html })
  });
  assert.equal(result, 'https://download123.mediafire.com/a/video.mp4');
});

test('يفك Base64 URL-safe دون padding في data-scrambled-url', async () => {
  const scrambled = Buffer.from('https://download123.mediafire.com/a/video.mp4').toString('base64url').replace(/=+$/, '');
  const html = '<div data-scrambled-url="' + scrambled + '"></div>';
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: html })
  });
  assert.equal(result, 'https://download123.mediafire.com/a/video.mp4');
});


test('يفك روابط MediaFire المخزنة بترميز HTML داخل JavaScript', async () => {
  const html = '<script>const d = "https:&sol;&sol;download123&#46;mediafire&#46;com&#47;a&#47;video.mp4";</script>';
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: html })
  });
  assert.equal(result, 'https://download123.mediafire.com/a/video.mp4');
});

test('يفك رابط التنزيل المشفر أكثر من مرة داخل بيانات الصفحة', async () => {
  const encoded = encodeURIComponent(encodeURIComponent('https://download123.mediafire.com/a/video.mp4'));
  const result = await resolveMediaFireUrl('https://www.mediafire.com/file/id/video', {
    request: async url => ({ status: 200, url, data: '<script>window.file="' + encoded + '"</script>' })
  });
  assert.equal(result, 'https://download123.mediafire.com/a/video.mp4');
});
