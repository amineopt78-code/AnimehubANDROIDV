import test from 'node:test';
import assert from 'node:assert/strict';
import { patchMainActivity, patchManifest, patchGradle } from './add-native-plugins.mjs';

test('registers both native plugins exactly once', () => {
  const input = 'package com.animehub.mobile;\\npublic class MainActivity extends BridgeActivity {}\\n';
  const once = patchMainActivity(input);
  const twice = patchMainActivity(once);
  assert.equal((twice.match(/registerPlugin\\(HeaderProxyPlugin.class\\);/g) || []).length, 1);
  assert.equal((twice.match(/registerPlugin\\(Media3PlayerPlugin.class\\);/g) || []).length, 1);
  assert.match(twice, /super\\.onCreate\\(savedInstanceState\\)/);
});

test('adds Media3 activity and cleartext loopback permission once', () => {
  const input = '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application></application></manifest>';
  const once = patchManifest(input);
  const twice = patchManifest(once);
  assert.equal((twice.match(/Media3PlayerActivity/g) || []).length, 1);
  assert.match(twice, /android:usesCleartextTraffic="true"/);
});

test('adds Media3 and Jsoup dependencies idempotently', () => {
  const once = patchGradle('plugins {}\\n\\ndependencies {\\n}\\n');
  const twice = patchGradle(once);
  assert.equal((twice.match(/androidx\\.media3:media3-exoplayer:1\\.5\\.1/g) || []).length, 1);
  assert.equal((twice.match(/androidx\\.media3:media3-ui:1\\.5\\.1/g) || []).length, 1);
  assert.equal((twice.match(/androidx\\.media3:media3-exoplayer-hls:1\\.5\\.1/g) || []).length, 1);
  assert.equal(twice.includes('org.jsoup:jsoup:1.18.3'), true);
});
