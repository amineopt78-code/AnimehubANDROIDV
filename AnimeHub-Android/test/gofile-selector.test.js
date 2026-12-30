import test from 'node:test';
import assert from 'node:assert/strict';
import { selectGoFileVideo } from '../../server/worker/worker.js';

test('GoFile finds a video with no extension when MIME type says video', () => {
  const result = selectGoFileVideo({
    file1: { type: 'file', name: 'episode-01', mimetype: 'video/mp4', link: 'https://store1.gofile.io/download/web/abc/episode-01' }
  });
  assert.equal(result?.url, 'https://store1.gofile.io/download/web/abc/episode-01');
});

test('GoFile walks nested folder objects and selects the highest quality video', () => {
  const result = selectGoFileVideo({
    folder: { type: 'folder', children: {
      nested: { type: 'folder', children: {
        low: { type: 'file', name: 'episode-720p.mp4', link: 'https://store1.gofile.io/download/web/a/720.mp4' },
        high: { type: 'file', name: 'episode-1080p.mp4', link: 'https://store1.gofile.io/download/web/a/1080.mp4' }
      } }
    } }
  });
  assert.equal(result?.url, 'https://store1.gofile.io/download/web/a/1080.mp4');
});

test('GoFile ignores folders, invalid hosts, and non-video files', () => {
  const result = selectGoFileVideo({
    folder: { type: 'folder', name: 'folder.mp4', link: 'https://store1.gofile.io/folder.mp4' },
    text: { type: 'file', name: 'notes.txt', link: 'https://store1.gofile.io/notes.txt' },
    bad: { type: 'file', name: 'episode.mp4', link: 'https://evil.example/episode.mp4' }
  });
  assert.equal(result, null);
});
