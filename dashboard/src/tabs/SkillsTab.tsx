import React, { useRef, useState } from 'react';
import type { SkillsTabProps } from '../hooks/useSkillsController.ts';

function SkillList({ list, selected, select }: Pick<SkillsTabProps, 'list' | 'selected' | 'select'>) {
  const [filter, setFilter] = useState('');
  const skills = (list?.skills ?? []).filter((skill) => skill.name.includes(filter.trim().toLowerCase()));
  return (
    <>
      <input className="sk-search" placeholder="Filter skills…" value={filter} onChange={(event) => setFilter(event.target.value)} />
      <div className="sk-list">
        {skills.map((skill) => (
          <div key={skill.name} className={`sk-item${skill.name === selected ? ' sel' : ''}${skill.error === null ? '' : ' err'}`} onClick={() => { void select(skill.name); }}>
            <span className="n">/{skill.name}</span>
            {skill.description !== '' && <span className="d">{skill.description}</span>}
            <span className="m">{skill.error ?? `${skill.files.length + 1} files`}</span>
          </div>
        ))}
      </div>
    </>
  );
}

function Editor({ list, selected, selectedError, draft, dirty, edit, revert, save, remove }: SkillsTabProps) {
  if (selected === null || list === null) return <div className="sk-empty">Select a skill or drop one in to edit it.</div>;
  const separator = list.root.includes('\\') ? '\\' : '/';
  const path = <span className="path mono">{[list.root, selected, 'SKILL.md'].join(separator)}</span>;
  const deleteButton = <button type="button" className="ghost-btn bad" onClick={() => { void remove(); }}>Delete</button>;
  if (draft === null) {
    return (
      <div className="sk-head">
        <h2>/{selected}</h2>
        {path}
        <span className="error">{selectedError}</span>
        <div className="sk-actions">{deleteButton}</div>
      </div>
    );
  }
  const editFile = (index: number, content: string) => edit({ files: draft.files.map((file, at) => (at === index ? { ...file, content } : file)) });
  return (
    <>
      <div className="sk-head">
        <h2>/{selected}</h2>
        {path}
        {dirty && <span className="sk-dirty">● unsaved</span>}
        <div className="sk-actions">
          <button type="button" className="ghost-btn" onClick={() => { void revert(); }}>Revert</button>
          {deleteButton}
          <button type="button" className="ghost-btn acc" onClick={() => { void save(); }}>Save</button>
        </div>
      </div>
      <div className="sk-body">
        <div className="sk-field">
          <label htmlFor="sk-name">Name (slash command)</label>
          <input id="sk-name" className="mono" value={draft.name} onChange={(event) => edit({ name: event.target.value })} />
          <span className="hint">Lowercase, digits, dashes. Renaming moves the folder.</span>
        </div>
        <div className="sk-field">
          <label htmlFor="sk-desc">Description</label>
          <input id="sk-desc" value={draft.description} onChange={(event) => edit({ description: event.target.value })} />
          <span className="hint">Shown in the / menu only. Never sent to the model unless the skill is invoked.</span>
        </div>
        <div className="sk-field">
          <label htmlFor="sk-text">Body (markdown)</label>
          <textarea id="sk-text" value={draft.body} onChange={(event) => edit({ body: event.target.value })} />
        </div>
        {draft.files.map((file, index) => (
          <div key={file.path} className="sk-field">
            <div className="sk-file-label">
              <label htmlFor={`sk-file-${index}`} className="mono">{file.path}</label>
              <button type="button" className="ghost-btn" onClick={() => edit({ files: draft.files.filter((_, at) => at !== index) })}>Remove {file.path}</button>
            </div>
            <textarea id={`sk-file-${index}`} className="sk-file" value={file.content} onChange={(event) => editFile(index, event.target.value)} />
          </div>
        ))}
      </div>
    </>
  );
}

/** The Skills tab: import, list, edit and delete skills under the skills folder. */
export function SkillsTab(props: SkillsTabProps) {
  const { list, selected, error, select, newSkill, importDrop, importPicked } = props;
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div className="sk-root">
      <div className="sk-pane">
        <div className="sk-top">
          <span className="hint">{list?.skills.length ?? 0} skills · invoked only with /name in chat</span>
          <button type="button" className="ghost-btn acc" onClick={() => { void newSkill(); }}>+ New skill</button>
        </div>
        <div
          className={`sk-drop${over ? ' over' : ''}`}
          onClick={() => picker.current?.click()}
          onDragOver={(event) => { event.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(event) => { event.preventDefault(); setOver(false); void importDrop(event.dataTransfer); }}
        >
          <b>Drop skill files here</b>SKILL.md or a skill folder — or click to browse
        </div>
        <input
          ref={picker} type="file" multiple accept=".md" hidden aria-label="Choose skill files"
          onChange={(event) => {
            if (event.target.files) void importPicked(event.target.files);
            event.target.value = '';
          }}
        />
        <div className="sk-folder">
          <span className="mono">{list?.root ?? ''}</span>
          <span>Rescanned whenever this list opens.</span>
        </div>
        <SkillList list={list} selected={selected} select={select} />
      </div>
      <div className="sk-editor">
        {error !== null && <p className="error" role="alert">{error}</p>}
        <Editor {...props} />
      </div>
    </div>
  );
}
