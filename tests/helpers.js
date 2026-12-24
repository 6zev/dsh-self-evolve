import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../lib/config.js';
import { Store } from '../lib/store.js';
import { SkillLibrary } from '../lib/skills.js';

export function makeEnv(configOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-'));
  const config = normalizeConfig({
    dshHome: root,
    dataDir: path.join(root, 'self-evolve'),
    skillsRoot: path.join(root, 'skills'),
    ...configOverrides,
  });
  const store = new Store(config, {});
  const library = new SkillLibrary(store, config);
  return { root, config, store, library };
}

export function userEvent(text) {
  return { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } };
}
export function toolCall(name) {
  return { type: 'tool/call', data: { name } };
}
export function toolResult(isError, message = '') {
  return {
    type: 'tool/result',
    data: { message: { role: 'tool', isError, content: [{ type: 'text', text: message }] } },
  };
}
export function turnEnd() {
  return { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } };
}
