(() => {
  'use strict';

  const sampleRate = 16000;
  const profiles = {
    'male-adult': 'm-adult',
    'female': 'f-mid',
    'male-young-child': 'child-young',
    'male-preteen': 'child-12',
    'male-mature': 'elder-50',
    'male-senior': 'm-elder'
  };
  const fallbackVoice = 'm-adult';

  function readClips({ total, CHs, getPcm }) {
    const chunkSize = CHs * sampleRate;
    const chunks = new Map();
    return async cue => {
      if (!Number.isFinite(cue.t) || !Number.isFinite(cue.e) || cue.e <= cue.t) return new Float32Array();
      let start = Math.max(0, Math.round(cue.t * sampleRate));
      let end = Math.min(Math.round(cue.e * sampleRate), start + 4 * sampleRate, total * chunkSize);
      if (end <= start) return new Float32Array();
      const out = new Float32Array(end - start);
      let written = 0;
      while (start < end) {
        const index = Math.floor(start / chunkSize);
        if (!chunks.has(index)) {
          chunks.set(index, await getPcm(index));
          if (chunks.size > 2) chunks.delete(chunks.keys().next().value);
        }
        const chunk = chunks.get(index);
        const offset = start - index * chunkSize;
        const samples = chunk.subarray(offset, offset + end - start);
        if (!samples.length) break;
        out.set(samples, written);
        written += samples.length;
        start += samples.length;
        if (offset + samples.length < chunkSize) break;
      }
      return out.subarray(0, written);
    };
  }

  function buildRequest(references, clips) {
    const gap = sampleRate / 4;
    const parts = [...references, ...clips];
    const audio = new Float32Array(parts.reduce((length, part) => length + part.audio.length + gap, 0));
    let cursor = 0;
    const windows = parts.map(part => {
      audio.set(part.audio, cursor);
      const range = { start: cursor / sampleRate, end: (cursor + part.audio.length) / sampleRate };
      cursor += part.audio.length + gap;
      return part.id ? { ...range, reference_speaker: part.id } : { ...range, cue: part.index };
    });
    const prompt = [
      'Listen to the actual voices in this audio montage. Each timestamp range identifies one excerpt.',
      'Some excerpts are known speaker references. For each numbered cue choose the speaker with dominant speech.',
      'Match recurring speakers by their actual voice (timbre, pitch, cadence), even when their words or emotion change.',
      'Reuse the reference speaker ID when the voice matches. Use new_1, new_2, etc. for new voices, reusing a new ID within this montage.',
      'Use speaker "unknown" when voices overlap, speech is too short, or the speaker cannot be identified confidently.',
      'Choose a dubbing voice profile from the audible characteristics only, never from names or dialogue.',
      'Profiles: female; male-young-child; male-preteen; male-adult; male-mature (middle-aged or 50s); male-senior; unknown.',
      'The female profile covers the available female age ranges. Use profile "unknown" if you cannot tell.',
      'Return JSON only, an array of {"index": cue, "speaker": "reference ID or new_N or unknown", "profile": "profile"} for every cue, no entries for references.',
      JSON.stringify(windows)
    ].join('\n');
    return { audio, prompt };
  }

  function validate(result, clips, references) {
    const byIndex = new Map();
    const cueIds = new Set(clips.map(clip => clip.index));
    const referenceIds = new Set(references.map(ref => ref.id));
    if (!Array.isArray(result) || result.length !== clips.length) {
      throw new Error('Gemini returned incomplete speaker assignments.');
    }
    for (const row of result) {
      if (!row || !cueIds.has(row.index) || byIndex.has(row.index) ||
          typeof row.speaker !== 'string' ||
          (row.speaker !== 'unknown' && !referenceIds.has(row.speaker) && !/^new_[1-9]\d?$/.test(row.speaker)) ||
          (row.profile !== 'unknown' && !Object.hasOwn(profiles, row.profile))) {
        throw new Error('Gemini returned an invalid speaker assignment.');
      }
      byIndex.set(row.index, row);
    }
    return byIndex;
  }

  async function analyze(cues, source, ask, progress) {
    const read = readClips(source);
    const speakers = new Map();
    const assignments = new Map();
    const cueBatchSize = 18;
    let nextSpeaker = 1;
    let analyzed = 0;
    for (let i = 0; i < cues.length; i += cueBatchSize) {
      const clips = [];
      for (const cue of cues.slice(i, i + cueBatchSize)) {
        const audio = await read(cue);
        if (audio.length >= sampleRate / 5) clips.push({ index: cue.index, audio });
      }
      if (clips.length) {
        const references = [...speakers.values()]
          .sort((a, b) => b.lastIndex - a.lastIndex).slice(0, 12);
        const { audio, prompt } = buildRequest(references, clips);
        const rows = validate(await ask(audio, prompt), clips, references);
        const newIds = new Map();
        for (const clip of clips) {
          const { speaker, profile } = rows.get(clip.index);
          if (speaker === 'unknown') {
            assignments.set(clip.index, { profile });
            continue;
          }
          let id = speaker;
          if (speaker.startsWith('new_')) {
            if (!newIds.has(speaker)) newIds.set(speaker, 'speaker_' + nextSpeaker++);
            id = newIds.get(speaker);
          }
          if (!speakers.has(id)) {
            speakers.set(id, { id, audio: clip.audio, votes: new Map(), lastIndex: clip.index });
          }
          const known = speakers.get(id);
          if (clip.audio.length > known.audio.length) known.audio = clip.audio;
          known.lastIndex = clip.index;
          if (Object.hasOwn(profiles, profile)) known.votes.set(profile, (known.votes.get(profile) || 0) + 1);
          assignments.set(clip.index, { id });
        }
        analyzed += clips.length;
      }
      progress(Math.min(i + cueBatchSize, cues.length), cues.length);
    }
    if (!analyzed) throw new Error('No original audio was available at the subtitle timestamps.');

    const voiceBySpeaker = new Map();
    for (const speaker of speakers.values()) {
      const votes = [...speaker.votes].sort((a, b) => b[1] - a[1]);
      const profile = votes.length && (votes.length === 1 || votes[0][1] > votes[1][1]) ? votes[0][0] : null;
      if (profile) voiceBySpeaker.set(speaker.id, profiles[profile]);
    }
    return cues.map(cue => {
      const match = assignments.get(cue.index) || {};
      const matchedVoice = match.id ? voiceBySpeaker.get(match.id) : profiles[match.profile];
      return {
        index: cue.index,
        speaker: match.id || '',
        voice: matchedVoice || fallbackVoice,
        uncertain: !match.id || !matchedVoice
      };
    });
  }

  window.speakerAudio = { analyze };
})();
