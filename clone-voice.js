(() => {
  'use strict';

  const gateway = 'https://khmer-voice.fastapicloud.dev';
  const voices = [
    ['m-adult', 'ប្រុសពេញវ័យ'],
    ['f-mid', 'ស្រីវ័យកណ្ដាល'],
    ['child-young', 'ក្មេង'],
    ['child-12', 'ក្មេងអាយុ 12'],
    ['m-elder', 'ប្រុសវ័យចាស់'],
    ['elder-50', 'ប្រុសអាយុ 50+'],
    ['sister', 'សំឡេងប្អូនស្រី']
  ];
  const voiceIds = new Set(voices.map(([id]) => id));
  let pending = Promise.resolve();

  function appendOptions(select) {
    for (const [id, label] of voices) select.add(new Option(label, id));
  }

  function cueSelect(cue, index, update) {
    const select = document.createElement('select');
    select.className = 'gbtn clone-voice-select';
    select.setAttribute('aria-label', 'សំឡេងក្លូន បន្ទាត់ទី ' + (index + 1));
    const automatic = voices.find(([id]) => id === cue.cloneAutoVoice);
    const automaticLabel = automatic ? 'ស្វ័យប្រវត្តិ · ' + automatic[1] : 'ស្វ័យប្រវត្តិ';
    select.add(new Option(automaticLabel + (cue.cloneUncertain ? ' (មិនច្បាស់)' : ''), ''));
    appendOptions(select);
    const currentVoice = () => voiceIds.has(cue.cloneVoice) ? cue.cloneVoice : '';
    select.value = currentVoice();
    select.addEventListener('change', () => {
      if (document.getElementById('genv').disabled) {
        select.value = currentVoice();
        return;
      }
      cue.cloneVoice = voiceIds.has(select.value) ? select.value : '';
      update();
    });
    return select;
  }

  function retryDelay(value, attempt) {
    if (value) {
      const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
      if (Number.isFinite(seconds)) return Math.max(1, Math.ceil(seconds));
    }
    return 5 * (attempt + 1);
  }

  function isBusy(error) {
    return error.status === 429 || error.status === 503;
  }

  async function fetchAudio(payload, reportWait) {
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 25000);
      let error;
      let retryAfter;
      try {
        const response = await fetch(gateway + '/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        if (response.ok) {
          const audio = await response.blob();
          if (audio.size >= 200) return audio;
          throw new Error('Kaggle returned empty audio');
        }
        const detail = (await response.text()).slice(0, 100);
        error = Object.assign(new Error('HTTP ' + response.status + ' ' + detail), { status: response.status });
        retryAfter = response.headers.get('Retry-After');
      } finally {
        clearTimeout(timeout);
      }
      if (!isBusy(error) || attempt >= 3) throw error;
      const seconds = retryDelay(retryAfter, attempt);
      if (reportWait) reportWait(seconds, error.status);
      await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    }
  }

  function request(text, voice, rate, reportWait) {
    const task = pending.then(() => fetchAudio({ text, voice, rate }, reportWait));
    pending = task.catch(() => {});
    return task;
  }

  async function generateBatch(indices, generate, log, warn) {
    const failed = [];
    let completed = 0;
    for (const index of indices) {
      try {
        for (const chunkSize of [140, 60, 28]) {
          try {
            await generate(index, chunkSize, (seconds, status) => {
              log('Kaggle HTTP ' + status + ' · line ' + (index + 1) + ' retries in ' + seconds + 's…');
            });
            break;
          } catch (error) {
            if (chunkSize === 28 || (error.status && error.status < 500) || isBusy(error)) throw error;
          }
        }
        completed++;
      } catch (error) {
        if (isBusy(error)) {
          throw new Error('Kaggle paused after ' + completed + '/' + indices.length +
            ' lines (HTTP ' + error.status + '). Press 🔊 Voice to resume the remaining lines.');
        }
        failed.push(index + 1);
        warn('✕ Line ' + (index + 1) + ': ' + error.message);
      }
      log('Generating Kaggle clone audio · ' + (completed + failed.length) + '/' + indices.length +
        (failed.length ? ' (' + failed.length + ' failed)' : ''));
    }
    if (failed.length) {
      throw new Error(failed.length + ' of ' + indices.length + ' lines failed (lines ' +
        failed.join(', ') + '). Press 🔊 Voice to retry those lines.');
    }
  }

  window.cloneVoice = { voices, voiceIds, appendOptions, cueSelect, request, generateBatch,
    isGateway: base => base === gateway };
  if (window.cloneVoice.isGateway(document.getElementById('eurl').value)) {
    appendOptions(document.getElementById('evoice'));
  }
})();
