import test from 'node:test';
import assert from 'node:assert/strict';
import { patchMainActivity, patchManifest, patchGradle } from './add-native-plugins.mjs';

test('registers all native plugins exactly once', () => {
  const nl = String.fromCharCode(10);
  const input = 'package com.animehub.mobile;' + nl + 'public class MainActivity extends BridgeActivity {}' + nl;
  const once = patchMainActivity(input);
  const twice = patchMainActivity(once);
  assert.equal(twice.split('registerPlugin(HeaderProxyPlugin.class);').length - 1, 1);
  assert.equal(twice.split('registerPlugin(AZShieldIdentityPlugin.class);').length - 1, 1);
  assert.equal(twice.split('registerPlugin(Media3PlayerPlugin.class);').length - 1, 1);
  assert.ok(twice.includes('super.onCreate(savedInstanceState)'));
});

test('adds Media3 activity and cleartext loopback permission once', () => {
  const input = '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application></application></manifest>';
  const once = patchManifest(input);
  const twice = patchManifest(once);
  assert.equal(twice.split('Media3PlayerActivity').length - 1, 1);
  assert.ok(twice.includes('android:usesCleartextTraffic="true"'));
});

test('adds Media3 and Jsoup dependencies idempotently', () => {
  const nl = String.fromCharCode(10);
  const once = patchGradle('plugins {}' + nl + 'dependencies {' + nl + '}' + nl);
  const twice = patchGradle(once);
  for (const dependency of [
    'androidx.media3:media3-exoplayer:1.5.1',
    'androidx.media3:media3-ui:1.5.1',
    'androidx.media3:media3-exoplayer-hls:1.5.1',
    'org.jsoup:jsoup:1.18.3'
  ]) {
    assert.equal(twice.split(dependency).length - 1, 1);
  }
});
