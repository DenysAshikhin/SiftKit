import React from 'react';
import type { SkillSummary } from '@siftkit/contracts';
import { getErrorMessage } from '../../../src/lib/errors.ts';
import { listSkills } from '../skills-api.ts';
import { filterSkills, findSlashQuery, removeSlashQuery } from '../lib/skill-slash.ts';

/** The composer textarea forwards its keys here; true means the palette consumed the key. */
export type SkillPaletteHandle = { handleKey(key: string): boolean };

type SkillList = { kind: 'loading' } | { kind: 'loaded'; skills: SkillSummary[] } | { kind: 'failed'; message: string };

/** The composer's `/` skill menu, open while the caret ends a slash token, and the session's skill chip. */
export function SkillPalette({ ref, draft, caret, skillName, onPick, onClear, onClose }: {
  ref: React.Ref<SkillPaletteHandle>;
  draft: string;
  caret: number | null;
  skillName: string | null;
  onPick(name: string, nextDraft: string): void;
  onClear(): void;
  onClose(): void;
}) {
  const match = caret === null ? null : findSlashQuery(draft, caret);
  const open = match !== null;
  const [list, setList] = React.useState<SkillList>({ kind: 'loading' });
  const [cursor, setCursor] = React.useState({ query: '', index: 0 });

  // The folder has no watcher, so every opening re-reads it.
  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setList({ kind: 'loading' });
    listSkills().then(
      (response) => { if (!cancelled) setList({ kind: 'loaded', skills: response.skills }); },
      (error) => { if (!cancelled) setList({ kind: 'failed', message: getErrorMessage(error) }); },
    );
    return () => { cancelled = true; };
  }, [open]);

  const matches = match !== null && list.kind === 'loaded' ? filterSkills(list.skills, match.query) : [];
  const active = match !== null && cursor.query === match.query ? Math.min(cursor.index, Math.max(matches.length - 1, 0)) : 0;

  React.useImperativeHandle(ref, () => ({
    handleKey(key) {
      if (match === null) return false;
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        const step = key === 'ArrowDown' ? 1 : -1;
        setCursor({ query: match.query, index: matches.length === 0 ? 0 : (active + step + matches.length) % matches.length });
        return true;
      }
      const chosen = matches[active];
      if ((key === 'Enter' || key === 'Tab') && chosen) {
        onPick(chosen.name, removeSlashQuery(draft, match));
        return true;
      }
      if (key === 'Escape') {
        onClose();
        return true;
      }
      return false;
    },
  }));

  return (
    <>
      {match !== null ? (
        <div className="palette" role="listbox" aria-label="Skills">
          <div className="hd">
            <span>Skills</span>
            {list.kind === 'loaded' ? <span>{matches.length} match{matches.length === 1 ? '' : 'es'}</span> : null}
          </div>
          {list.kind === 'failed' ? <div className="empty" role="alert">{list.message}</div>
            : list.kind === 'loading' ? <div className="empty">Loading skills…</div>
              : matches.length === 0 ? <div className="empty">No skill matches.</div>
                : matches.map((skill, index) => (
                  <div key={skill.name} className={index === active ? 'it act' : 'it'} role="option" aria-selected={index === active}
                    // Mouse-down keeps the textarea focused.
                    onMouseDown={(event) => { event.preventDefault(); onPick(skill.name, removeSlashQuery(draft, match)); }}>
                    <span className="n mono">/{skill.name}</span>
                    <span className="d">{skill.description}</span>
                  </div>
                ))}
          <div className="ft">↑↓ select · Enter / Tab attach · Esc close</div>
        </div>
      ) : null}
      {skillName !== null ? (
        <div className="skill-chips">
          <span className="skill-chip">
            <span>skill · /{skillName}</span>
            <button type="button" aria-label="Remove skill" title="Remove skill" onClick={onClear}>×</button>
          </span>
        </div>
      ) : null}
    </>
  );
}
