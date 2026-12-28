import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {validCatalog, restoreState, completedProgress, bookResume, nextChapter} from '../core.js';
import {validateTranscript, paragraphIndexAt, readingPosition} from '../reader.js';
import {mp3Frames, boundedMp3} from '../mp3.js';
import {archivedAudioPaths} from '../tools/build.mjs';

const id = 'hollow-throne-stories';
const file = path => new URL('../' + path, import.meta.url);
const read = path => fs.readFileSync(file(path));
const text = path => read(path).toString('utf8').replaceAll('\r\n', '\n');
const json = path => JSON.parse(text(path));
const hash = data => createHash('sha256').update(data).digest('hex');
const catalog = json('catalog.json');
const books = validCatalog(catalog);
const book = books.find(b => b.id === id);
const chapter = book?.chapters[0];
const metadata = 'manuscript/' + id + '/production.json';
const prior = books.slice(0, 2);
const covers = ['assets/' + id + '.png', 'assets/' + id + '-square.png'];
const worker = text('sw.js').match(/const SHELL=\[([\s\S]*?)\]\.concat\(TEXT_ASSETS\);/)[1];
const offline = [...worker.matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]);

function checkBytes(info, bytes) {
  assert.equal(bytes.length, info.bytes, info.path);
  assert.equal(hash(bytes), info.sha256, info.path);
}

test('short stories artwork fits the library and lock screen and preserves the offline shell', () => {
  for (const [index, path] of covers.entries()) {
    const png = read(path);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], index ? [512, 512] : [600, 800]);
    assert.equal(offline.filter(p => p === path).length, 1);
  }
  assert.equal(hash(JSON.stringify(offline.slice(0,31))),
    '3558beff66e1b1e8d07e45a4a68f21f29bf5d7f1ed8690cf6d876046a2db4e96');
  assert.ok(!offline.some(p => p.endsWith('.mp3')));
});

test('the collection appends to both established books and preserves existing library assets', () => {
  const manifest = json(metadata);
  assert.equal(manifest.bookId, id);
  assert.equal(books.filter(b => b.id === id).length, 1);
  assert.deepEqual(prior, manifest.previousBooks);
  assert.equal(hash(JSON.stringify(prior)), 'c02eaa6d45a170ff6c6937e5dfa6d2d732b6658f80ebb88bce0bee5c49375dc9');
  assert.equal(manifest.previousAssets.length, 182);
  assert.equal(hash(JSON.stringify(manifest.previousAssets)), 'c39eda738019c251de7fec93edd1763aa4586bc212834bd9265ac2a4b33c08ec');
  for (const info of manifest.previousAssets) {
    const bytes = /\.(json|svg)$/.test(info.path) ? Buffer.from(text(info.path)) : read(info.path);
    checkBytes(info, bytes);
  }
  assert.equal(book.title, 'The Hollow Throne: The Short Stories Collection');
  assert.equal(book.narrator, 'Julian Vale · Ensemble cast');
  assert.equal(book.ongoing, true);
  assert.deepEqual([book.cover, book.artwork], covers);
  assert.deepEqual(manifest.coverAssets.map(row => row.path), covers);
  for (const item of manifest.coverAssets) checkBytes(item, read(item.path));
  assert.equal(chapter.id, 'hollow-throne-stories-01');
  assert.equal(chapter.title, 'The Literal Hollow Throne');
  assert.equal(chapter.number, 1);
  assert.deepEqual(chapter, manifest.chapters[0].chapter);
  assert.equal(chapter.src, 'audio/' + id + '/chapter-01.mp3');
  assert.equal(chapter.transcript, 'text/' + id + '/chapter-01.json');
  assert.ok(!archivedAudioPaths(catalog).has(chapter.src));
});

test('story one preserves every paragraph, scene break and listening boundary', () => {
  const row = json(metadata).chapters[0];
  assert.equal(row.manuscript.path, 'manuscript/' + id + '/chapter-01.md');
  const source = text(row.manuscript.path);
  checkBytes(row.manuscript, Buffer.from(source));
  assert.equal(hash(source), 'a5b023d31457db4c51e870ad0f19ba4eac71968a36263e37886bab88c26a7e2d');
  assert.equal(row.reader.path, chapter.transcript);
  checkBytes(row.reader, Buffer.from(text(chapter.transcript)));
  const doc = validateTranscript(json(chapter.transcript), chapter.id, chapter.duration);
  const cues = doc.paragraphs;
  assert.equal(doc.duration, chapter.duration);
  assert.equal(cues.length, 255);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[0].kind, 'title');
  assert.equal(cues[0].text, chapter.title);
  assert.equal(cues.at(-1).end, chapter.duration);
  assert.equal(cues.filter(c => c.breakBefore).length, 6);
  const blocks = [];
  for (const [i,p] of cues.entries()) {
    assert.equal(p.kind === 'title', i === 0);
    if (p.breakBefore) blocks.push('* * *');
    blocks.push((i === 0 ? '# ' : '') + p.text);
    if (i) assert.equal(p.start, cues[i-1].end);
    assert.equal(paragraphIndexAt(cues, p.start), i);
    assert.equal(paragraphIndexAt(cues, (p.start+p.end)/2), i);
    assert.equal(readingPosition(cues, p.id), p.start);
  }
  assert.equal(blocks.join('\n\n'), source.trimEnd());
});

test('story one plays from local MP3 frames and supports a bounded sleep timer', async () => {
  const row = json(metadata).chapters[0];
  assert.equal(row.audio.path, chapter.src);
  const audio = read(chapter.src);
  checkBytes(row.audio, audio);
  const parsed = mp3Frames(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength));
  assert.ok(Math.abs(parsed.duration - chapter.duration) < .2);
  assert.ok(Math.abs(parsed.duration - row.frameDuration) < .0001);
  const cut = boundedMp3(parsed, 60);
  assert.ok(cut.blob.size < audio.length);
  const shortened = mp3Frames(await cut.blob.arrayBuffer());
  assert.ok(shortened.duration >= 60 && shortened.duration < 60.05);
});

test('a finished standalone story stops, then resumes at a later addition without disturbing book history', () => {
  const previous = prior.map(b => b.chapters.at(-1));
  const positions = Object.fromEntries(previous.map(c => [c.id, completedProgress(null, c.duration, 3210)]));
  const bookmark = {id:'fixture', bookId:prior[0].id, chapterId:previous[0].id, position:14, label:'A bookmark'};
  const state = restoreState({version:1, positions, bookmarks:[bookmark]});
  const firstRelease = {...book, chapters:[chapter]};
  assert.equal(bookResume(firstRelease, state).c, chapter);
  assert.equal(nextChapter(firstRelease, chapter.id), null);
  state.last = {bookId:id, chapterId:chapter.id};
  state.positions[chapter.id] = completedProgress(null, chapter.duration, 4567);
  const restored = restoreState(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(bookResume(firstRelease, restored), {c:chapter, p:chapter.duration});
  const future = {id:id + '-02', number:2, title:'Fixture', duration:99};
  const extended = {...book, chapters:[chapter, future]};
  assert.equal(nextChapter(extended, chapter.id), future);
  assert.deepEqual(bookResume(extended, restored), {c:future, p:0});
  assert.equal(restored.positions[chapter.id].finishedAt, 4567);
  assert.deepEqual(restored.bookmarks, [bookmark]);
  for (const previousChapter of previous)
    assert.deepEqual(restored.positions[previousChapter.id], positions[previousChapter.id]);
});
