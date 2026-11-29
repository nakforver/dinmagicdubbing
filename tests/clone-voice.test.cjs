const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const helper = fs.readFileSync(path.join(root, 'clone-voice.js'), 'utf8');
const speakerAudio = fs.readFileSync(path.join(root, 'speaker-audio.js'), 'utf8');
const bundle = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const packed = bundle.match(/\}\)\((\[.*\]),(\[[\d,\s]+\])\);?\s*$/s);
const key = JSON.parse(packed[2]);
const bytes = Buffer.from(JSON.parse(packed[1]).join(''), 'base64');
const source = Buffer.from(bytes.map((byte, i) =>
  (((byte >>> 3) | (byte << 5)) & 255) ^ key[i & 15] ^ ((i * 31) & 255)
)).toString('utf8');

function section(start, end) {
  return source.slice(source.indexOf(start), source.indexOf(end));
}

const gateway = 'https://khmer-voice.fastapicloud.dev';
const cloneIds = ['m-adult', 'f-mid', 'child-young', 'child-12', 'm-elder', 'elder-50', 'sister'];

function fixture(rows, respond = () => 200, identify) {
  const calls = [], waits = [], delays = [], analyses = [], saves = [];
  const options = [];
  rows.forEach((row, i) => {
    row.t ??= i + 0.7;
    row.e ??= row.t + 0.6;
  });
  const controls = {
    eurl: { value: gateway },
    evoice: { value: 'auto', add: option => options.push(option.value) },
    genv: { disabled: false },
    used: {}
  };
  let active = 0, peak = 0;
  const sandbox = vm.createContext({
    rows, controls, AbortController, Blob, Buffer,
    window: {},
    saves,
    total: Math.max(1, Math.ceil(Math.max(...rows.map(row => row.e)) / 10)),
    gem: async parts => {
      assert.equal(parts[0].inlineData.mimeType, 'audio/wav');
      const wav = Buffer.from(parts[0].inlineData.data, 'base64');
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
      const prompt = parts[1].text;
      const windows = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      analyses.push({ wav, windows, prompt });
      if (identify) return identify(windows, analyses.length);
      return windows.filter(window => 'cue' in window)
        .map(({ cue }) => ({ index: cue, speaker: 'new_1', profile: 'female' }));
    },
    document: {
      getElementById: id => controls[id],
      createElement: () => ({
        options: [], add(option) { this.options.push(option); },
        setAttribute() {}, addEventListener(type, listener) { this.change = listener; }
      })
    },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setTimeout: (callback, ms) => {
      if (ms !== 25000 && ms !== 4500) {
        delays.push(ms);
        queueMicrotask(callback);
      }
    },
    clearTimeout() {},
    fetch: async (url, init) => {
      if (url === gateway + '/ping') return { ok: true };
      assert.equal(url, gateway + '/tts');
      const body = JSON.parse(init.body);
      calls.push(body);
      const status = respond(body, calls.length);
      if (status !== 200) {
        return { ok: false, status, text: async () => 'clone busy',
          headers: { get: name => name === 'Retry-After' ? '12' : null } };
      }
      active++;
      peak = Math.max(peak, active);
      return { ok: true, blob: async () => {
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return new Blob([Buffer.alloc(220)]);
      } };
    },
    log: message => waits.push(message)
  });
  vm.runInContext(helper, sandbox);
  vm.runInContext(speakerAudio, sandbox);
  vm.runInContext(`
    const segs = rows;
    const $ = id => controls[id];
    const curFile = {};
    const keyList = () => ['configured'];
    const _0x1165 = async () => ({
      total, CHs: 10,
      getPcm: async index => new Float32Array(160000).fill(index % 2 ? 0.5 : 0.25)
    });
    const _0x13fc = cues => cues.map(cue => ({ ...cue }));
    const _0x140d = async data => saves.push(data);
    const _0x141e = async (index, blob) => { segs[index].audio = blob; };
    const _0x1286 = async () => {};
    const _0x14d9 = index => { segs[index].audio = null; };
    const _0x1440 = () => {};
    const _mac = () => ({});
    const decode = async () => ({
      sampleRate: 8000, length: 100, getChannelData: () => new Float32Array(100)
    });
    const blog = log;
    const b64 = async buffer => Buffer.from(buffer).toString('base64');
    ${section('function wav(pcm)', 'async function _0x1110(file)')}
    ${section('const _0x1176 = ', 'async function _0x11ed(')}
    globalThis.generate = _0x11dc;
  `, sandbox);
  return { ...sandbox, calls, waits, delays, options, analyses, peak: () => peak };
}

test('the shipped pipeline sends all 84 cues in order, preserving all seven clone voices', async () => {
  const rows = Array.from({ length: 84 }, (_, i) => ({ km: 'សួស្តី', cloneVoice: cloneIds[i % 7] }));
  const app = fixture(rows);
  await app.generate();
  assert.equal(app.peak(), 1);
  assert.equal(app.calls.length, 84);
  assert.deepEqual(app.calls.map(body => body.voice), rows.map(row => row.cloneVoice));
  assert.ok(rows.every(row => row.audio instanceof Blob));
  assert.deepEqual(app.options, cloneIds);
});

test('all chunks of a long subtitle keep the same clone voice and run one at a time', async () => {
  const app = fixture([{ km: 'សូមស្វាគមន៍ '.repeat(28), cloneVoice: 'child-12' }]);
  await app.generate();
  assert.ok(app.calls.length > 1);
  assert.ok(app.calls.every(body => body.voice === 'child-12'));
  assert.equal(app.peak(), 1);
});

test('a 503 waits for Retry-After and resends the same cue before going on', async () => {
  const app = fixture([{ km: 'សួស្តី', cloneVoice: 'sister' }, { km: 'អរគុណ', cloneVoice: 'm-elder' }],
    (_, count) => count === 1 ? 503 : 200);
  await app.generate();
  assert.deepEqual(app.delays, [12000]);
  assert.deepEqual(app.calls.map(body => body.voice), ['sister', 'sister', 'm-elder']);
  assert.deepEqual(app.calls[0], app.calls[1]);
});

test('sustained overload pauses without losing successful audio and only missing lines resume', async () => {
  const rows = [{ km: 'សួស្តី' }, { km: 'អរគុណ' }, { km: 'ជួបគ្នា' }];
  let busy = true;
  const app = fixture(rows, body => busy && body.text === 'អរគុណ' ? 503 : 200);
  await assert.rejects(app.generate(), /paused after 1\/3.*503/);
  assert.ok(rows[0].audio);
  assert.deepEqual(app.calls.map(body => body.text), ['សួស្តី', 'អរគុណ', 'អរគុណ', 'អរគុណ', 'អរគុណ']);
  busy = false;
  await app.generate();
  assert.deepEqual(app.calls.slice(5).map(body => body.text), ['អរគុណ', 'ជួបគ្នា']);
  assert.equal(app.analyses.length, 1, 'resuming does not analyze the original audio again');
});

test('matching source audio keeps characters consistent across batches and ignores identical text and old gender tags', async () => {
  const rows = Array.from({ length: 24 }, () => ({ km: 'សួស្តី', g: 'm' }));
  rows[0].audio = new Blob([Buffer.alloc(250)]);
  const app = fixture(rows, undefined, (windows, batch) => {
    if (batch === 2) {
      assert.deepEqual(windows.filter(window => window.reference_speaker)
        .map(window => window.reference_speaker).sort(), ['speaker_1', 'speaker_2']);
    }
    return windows.filter(window => 'cue' in window).map(({ cue }) => ({
      index: cue,
      speaker: batch === 1 ? 'new_' + (cue % 2 + 1) : 'speaker_' + (cue % 2 + 1),
      profile: batch === 1 ? (cue % 2 ? 'female' : 'male-young-child') : 'unknown'
    }));
  });
  await app.generate();
  assert.equal(app.analyses.length, 2);
  assert.ok(app.analyses.every(({ prompt, wav }) => !prompt.includes('សួស្តី') && wav.length > 44));
  assert.equal(app.calls.length, 24, 'legacy cached audio is regenerated after matching');
  assert.deepEqual(app.calls.map(body => body.voice), rows.map((_, i) => i % 2 ? 'f-mid' : 'child-young'));
  assert.equal(rows[0].cloneSpeaker, rows[18].cloneSpeaker);
  assert.equal(app.saves[0].segs[19].cloneAutoVoice, 'f-mid');
  const firstBatch = app.analyses[0];
  const crossing = firstBatch.windows.find(window => window.cue === 9);
  const sample = seconds => firstBatch.wav.readInt16LE(44 + Math.round(seconds * 16000) * 2);
  assert.ok(sample(crossing.start + 0.45) > sample(crossing.start + 0.1),
    'the cue audio includes samples on both sides of the source chunk boundary');
});

test('incomplete speaker analysis leaves existing audio intact and starts no clone requests', async () => {
  const audio = new Blob([Buffer.alloc(250)]);
  const rows = [{ km: 'សួស្តី', audio }];
  const app = fixture(rows, undefined, () => []);
  await assert.rejects(app.generate(), /incomplete speaker assignments/);
  assert.equal(rows[0].audio, audio);
  assert.equal(app.calls.length, 0);
});
