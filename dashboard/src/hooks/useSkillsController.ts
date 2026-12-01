import { useEffect, useState } from 'react';
import { SKILL_FILE_NAME, type SkillDocument, type SkillImportRequest, type SkillListResponse } from '@siftkit/contracts';

import { getErrorMessage } from '../../../src/lib/errors.ts';
import { deleteSkill, getSkill, importSkill, listSkills, updateSkill } from '../skills-api.ts';

type SkillFiles = SkillImportRequest['files'];

const NEW_SKILL_NAME = 'new-skill';
const NEW_SKILL_MARKDOWN = `---\nname: ${NEW_SKILL_NAME}\ndescription: Describe when to use this skill.\n---\n\n# New skill\n`;

const isMarkdown = (file: File): boolean => file.name.toLowerCase().endsWith('.md');
const isDirectory = (entry: FileSystemEntry | null): entry is FileSystemDirectoryEntry => entry instanceof FileSystemDirectoryEntry;

const decoder = new TextDecoder('utf-8', { fatal: true });

/** Decodes strictly so a binary file fails loudly instead of being corrupted into U+FFFD. */
async function readText(file: File, path: string): Promise<string> {
  try {
    return decoder.decode(await file.arrayBuffer());
  } catch {
    throw new Error(`${path} is not valid UTF-8 text.`);
  }
}

async function readMarkdown(files: readonly File[], lone: boolean): Promise<SkillFiles> {
  return Promise.all(files.map(async (file) => {
    const path = lone ? SKILL_FILE_NAME : file.name;
    return { path, content: await readText(file, path) };
  }));
}

const readBatch = (reader: FileSystemDirectoryReader) => new Promise<FileSystemEntry[]>((resolve, reject) => { reader.readEntries(resolve, reject); });

async function readEntry(entry: FileSystemEntry): Promise<SkillFiles> {
  if (entry.name.startsWith('.')) return [];
  if (isDirectory(entry)) {
    const reader = entry.createReader();
    const children: FileSystemEntry[] = [];
    for (let batch = await readBatch(reader); batch.length > 0; batch = await readBatch(reader)) children.push(...batch);
    return (await Promise.all(children.map(readEntry))).flat();
  }
  if (!(entry instanceof FileSystemFileEntry)) return [];
  const file = await new Promise<File>((resolve, reject) => { entry.file(resolve, reject); });
  const path = entry.fullPath.replace(/^\//u, '');
  return [{ path, content: await readText(file, path) }];
}

/** Reads dropped folders recursively and loose .md files; a lone .md file becomes SKILL.md. */
async function readDrop(transfer: DataTransfer): Promise<SkillFiles> {
  const directories = Array.from(transfer.items, (item) => item.webkitGetAsEntry()).filter(isDirectory);
  const markdown = Array.from(transfer.files).filter(isMarkdown);
  const loose = await readMarkdown(markdown, directories.length === 0 && markdown.length === 1);
  return [...loose, ...(await Promise.all(directories.map(readEntry))).flat()];
}

/** Skill list, the selected skill's draft, and every mutation; reloads the list whenever the tab opens. */
export function useSkillsController(active: boolean) {
  const [list, setList] = useState<SkillListResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<SkillDocument | null>(null);
  const [draft, setDraft] = useState<SkillDocument | null>(null);
  const [error, setError] = useState<string | null>(null);

  const dirty = JSON.stringify(draft) !== JSON.stringify(loaded);

  const selectedError = list?.skills.find((skill) => skill.name === selected)?.error ?? null;

  const keepsEdits = (): boolean => dirty && !window.confirm(`Discard unsaved changes to /${selected}?`);
  const refresh = async (): Promise<void> => { setList(await listSkills()); };
  const show = (doc: SkillDocument | null): void => {
    setSelected(doc?.name ?? null);
    setLoaded(doc);
    setDraft(doc);
  };
  const importAll = async (files: SkillFiles): Promise<void> => {
    if (files.length === 0) return;
    let result = await importSkill({ files, overwrite: false });
    if (result.kind === 'exists') {
      if (!window.confirm(`${result.message}. Replace it?`)) return;
      result = await importSkill({ files, overwrite: true });
    }
    if (result.kind === 'exists') throw new Error('The skill still exists after an overwrite import.');
    await refresh();
    show(result.skill);
  };

  useEffect(() => {
    if (!active) return;
    setError(null);
    refresh().catch((caught) => setError(getErrorMessage(caught)));
  }, [active]);

  return {
    list, selected, selectedError, draft, dirty, error,
    select: async (name: string) => {
      setError(null);
      try {
        if (keepsEdits()) return;
        if (list?.skills.find((skill) => skill.name === name)?.error) {
          setSelected(name);
          setLoaded(null);
          setDraft(null);
          return;
        }
        show(await getSkill(name));
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
    edit: (patch: Partial<SkillDocument>) => setDraft((current) => (current === null ? null : { ...current, ...patch })),
    revert: async () => {
      setError(null);
      try {
        if (selected !== null) show(await getSkill(selected));
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
    save: async () => {
      setError(null);
      try {
        if (selected === null || draft === null) return;
        const saved = await updateSkill(selected, draft);
        await refresh();
        show(saved);
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
    remove: async () => {
      setError(null);
      try {
        if (selected === null || !window.confirm(`Delete /${selected}?`)) return;
        await deleteSkill(selected);
        show(null);
        await refresh();
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
    newSkill: async () => {
      setError(null);
      try {
        if (keepsEdits()) return;
        const result = await importSkill({ files: [{ path: SKILL_FILE_NAME, content: NEW_SKILL_MARKDOWN }], overwrite: false });
        if (result.kind === 'created') {
          await refresh();
          show(result.skill);
        } else {
          show(await getSkill(NEW_SKILL_NAME));
        }
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
    importDrop: async (transfer: DataTransfer) => {
      setError(null);
      try {
        if (keepsEdits()) return;
        await importAll(await readDrop(transfer));
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
    importPicked: async (files: FileList) => {
      setError(null);
      try {
        if (keepsEdits()) return;
        const markdown = Array.from(files).filter(isMarkdown);
        await importAll(await readMarkdown(markdown, markdown.length === 1));
      } catch (caught) { setError(getErrorMessage(caught)); }
    },
  };
}

export type SkillsTabProps = ReturnType<typeof useSkillsController>;
