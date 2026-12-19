import { readFile } from 'node:fs/promises';
import { hasManagedConnection } from './managed.js';

const ID = 'tokenwise-routing';
const FILE = `skills/${ID}/SKILL.md`;
export const SKILL_ASSET = `src/${FILE}`;

// This package owns the frontmatter format: a fixed name and one plain,
// double-quoted description. No general YAML parser or other metadata.
export function parseRoutingSkill(source) {
  const text = source.replace(/\r\n/g, '\n');
  const fields = /^---\nname: tokenwise-routing\ndescription: "([^"\\\n]+)"\n---\n/.exec(text);
  const description = fields?.[1].trim();
  const content = fields && text.slice(fields[0].length).trim();
  if (!description || !content || /[\u0000-\u0008\u000b-\u001f\u007f\ufffd]/.test(text)) {
    throw new Error('Invalid TokenWise skill metadata or empty body.');
  }
  return { id: ID, name: ID, description, content, path: `skill://${ID}/SKILL.md` };
}

// One read per plugin module, including when several projects load it.
let bundledSkill;
export async function registerRoutingSkill(ctx) {
  if (!hasManagedConnection() || typeof ctx.skill?.transform !== 'function') return;
  try {
    bundledSkill ??= readFile(new URL(FILE, import.meta.url), 'utf8').then(parseRoutingSkill);
    const skill = await bundledSkill;
    return await ctx.skill.transform(editor => {
      try {
        if (editor.list().some(({ id, name }) => id === ID || name === ID)) return;
        editor.add({ ...skill });
      } catch {
        // Skill discovery must never disable routing.
      }
    });
  } catch {
    // Missing or invalid bundles are reported by doctor. The skill is optional
    // at runtime even when a host rejects its transform.
  }
}
