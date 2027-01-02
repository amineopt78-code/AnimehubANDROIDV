import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchMainActivity, patchManifest, install } from '../scripts/add-native-plugins.mjs';
import { createDeviceRequest } from '../src/sources/device-request.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = 'package com.animehub.mobile;\n\nimport com.getcapacitor.BridgeActivity;\n\npublic class MainActivity extends BridgeActivity {}\n';

test('تسجيل الإضافة الأصلية في MainActivity قبل super.onCreate، وبلا تكرار عند إعادة التشغيل', () => {
  const once = patchMainActivity(TEMPLATE);
  assert.ok(once.indexOf('registerPlugin(HeaderProxyPlugin.class)') < once.indexOf('super.onCreate'));
  assert.equal(patchMainActivity(once), once);
  const custom = patchMainActivity('public class MainActivity extends BridgeActivity {\n  @Override\n  public void onCreate(Bundle b) {\n    super.onCreate(b);\n  }\n}');
  assert.ok(custom.indexOf('registerPlugin') < custom.indexOf('super.onCreate'));
});

test('المانيفست يسمح بـ HTTP على الحلقة المحلية بإضافة usesCleartextTraffic مرة واحدة', () => {
  const xml = '<manifest><application android:label="x"></application></manifest>';
  const once = patchManifest(xml);
  assert.match(once, /<application android:usesCleartextTraffic="true"/);
  assert.equal(patchManifest(once).match(/usesCleartextTraffic/g).length, 1);
  assert.match(patchManifest('<application android:usesCleartextTraffic="false">'), /"true"/);
});

test('install: ينسخ ملف Java ويسجله ويعدّل المانيفست على مشروع مُنشأ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  const java = join(dir, 'android/app/src/main/java/com/animehub/mobile');
  mkdirSync(java, { recursive: true });
  mkdirSync(join(dir, 'native'));
  mkdirSync(join(dir, 'assets/android-icons'), { recursive: true });
  copyFileSync(join(root, 'assets/android-icons/ic_launcher.png'), join(dir, 'assets/android-icons/ic_launcher.png'));
  copyFileSync(join(root, 'native/HeaderProxyPlugin.java'), join(dir, 'native/HeaderProxyPlugin.java'));
  copyFileSync(join(root, 'native/WitanimeWebViewPlugin.java'), join(dir, 'native/WitanimeWebViewPlugin.java'));
  copyFileSync(join(root, 'native/AZShieldIdentityPlugin.java'), join(dir, 'native/AZShieldIdentityPlugin.java'));
  writeFileSync(join(java, 'MainActivity.java'), TEMPLATE);
  writeFileSync(join(dir, 'android/app/src/main/AndroidManifest.xml'), '<manifest><application></application></manifest>');
  install(dir); install(dir);
  assert.ok(existsSync(join(java, 'HeaderProxyPlugin.java')));
  assert.ok(existsSync(join(java, 'WitanimeWebViewPlugin.java')));
  assert.ok(existsSync(join(java, 'AZShieldIdentityPlugin.java')));
  assert.equal(readFileSync(join(java, 'MainActivity.java'), 'utf8').match(/registerPlugin\(WitanimeWebViewPlugin/g).length, 1);
  assert.equal(readFileSync(join(java, 'MainActivity.java'), 'utf8').match(/registerPlugin\(HeaderProxyPlugin/g).length, 1);
  assert.throws(() => install(mkdtempSync(join(tmpdir(), 'empty-'))), /cap add android/);
});

test('الوسيط الأصلي: الملف يعلن الواجهة نفسها التي يستدعيها JavaScript وقيود الأمان', () => {
  const java = readFileSync(join(root, 'native/HeaderProxyPlugin.java'), 'utf8');
  assert.match(java, /@CapacitorPlugin\(name = "HeaderProxy"\)/);
  assert.match(java, /public void open\(PluginCall call\)/);
  assert.match(java, /public void close\(PluginCall call\)/);
  assert.match(java, /InetAddress\.getByName\("127\.0\.0\.1"\)/);
  assert.match(java, /"https"\.equalsIgnoreCase/);
});

test('createDeviceRequest: يعطّل التحويل التلقائي ويمرر الترويسات والجسم', async () => {
  let seen;
  const request = createDeviceRequest({ request: async o => { seen = o; return { status: 302, headers: { Location: 'https://a/b' }, data: '' }; } });
  const reply = await request({ method: 'POST', url: 'https://a/x', headers: { 'X-CSRF-TOKEN': 't' }, body: 'b' });
  assert.equal(seen.disableRedirects, true);
  assert.equal(seen.headers['X-CSRF-TOKEN'], 't');
  assert.equal(seen.data, 'b');
  assert.equal(reply.status, 302);
  assert.equal(reply.url, 'https://a/x');
});

test('install الكامل: يُنسخ المحلّل والمستخرج معًا، فلا يفشل بناء Media3 بسبب فئة ناقصة', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-full-'));
  const java = join(dir, 'android/app/src/main/java/com/animehub/mobile');
  mkdirSync(java, { recursive: true });
  mkdirSync(join(dir, 'native'));
  mkdirSync(join(dir, 'native/res/layout'), { recursive: true });
  mkdirSync(join(dir, 'assets/android-icons'), { recursive: true });
  copyFileSync(join(root, 'assets/android-icons/ic_launcher.png'), join(dir, 'assets/android-icons/ic_launcher.png'));
  copyFileSync(join(root, 'native/res/layout/animehub_media3_player_view.xml'), join(dir, 'native/res/layout/animehub_media3_player_view.xml'));
  for (const name of ['HeaderProxyPlugin.java', 'WitanimeWebViewPlugin.java', 'AZShieldIdentityPlugin.java', 'Media3PlayerPlugin.java', 'Media3PlayerActivity.java', 'MediaFireResolver.java', 'MediaFireExtractor.java']) {
    copyFileSync(join(root, 'native', name), join(dir, 'native', name));
  }
  writeFileSync(join(java, 'MainActivity.java'), TEMPLATE);
  writeFileSync(join(dir, 'android/app/src/main/AndroidManifest.xml'), '<manifest><application></application></manifest>');
  writeFileSync(join(dir, 'android/app/build.gradle'), 'android {}\ndependencies {\n}\n');
  install(dir);
  for (const name of ['MediaFireResolver.java', 'MediaFireExtractor.java']) assert.ok(existsSync(join(java, name)), name);
  // المحلّل لا يعتمد على Jsoup بعد الآن، فلا يجوز أن يستورده أي ملف من الفئتين.
  for (const name of ['MediaFireResolver.java', 'MediaFireExtractor.java']) assert.doesNotMatch(readFileSync(join(root, 'native', name), 'utf8'), /org\.jsoup/);
});
