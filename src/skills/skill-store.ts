import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  SKILL_CLOSE_LINE,
  SKILL_FILE_NAME,
  SKILL_MAX_BYTES,
  SkillDocumentSchema,
  comparePaths,
  type SkillDocument,
  type SkillImportRequest,
  type SkillListResponse,
} from '@siftkit/contracts';
import { getRuntimeRoot } from '../config/paths.ts';
import { toError } from '../lib/errors.ts';
import { parseSkillMarkdown, renderSkillMarkdown } from './skill-frontmatter.ts';

const UTF8 = new TextDecoder('utf-8', { fatal: true });

type Entry = { path: string; bytes: Buffer };
type Folder = { skill: Buffer | undefined; files: Entry[] };

export class SkillError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export function getSkillsRoot(): string {
  return path.join(getRuntimeRoot(), 'skills');
}

const unknownSkill = (name: string): SkillError => new SkillError(404, `Unknown skill /${name}`);

/** True when `relative` stays inside its folder and is already in normal `/` form. */
function isInsideFolder(relative: string): boolean {
  const base = path.resolve(path.sep, 'skill');
  const normalized = path.relative(base, path.resolve(base, relative)).split(path.sep).join('/');
  return relative !== '' && !path.isAbsolute(relative) && normalized !== '..' && !normalized.startsWith('../') && normalized === relative;
}

function readEntries(directory: string, prefix: string): Entry[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((dirent) => {
    const relative = `${prefix}${dirent.name}`;
    if (dirent.isDirectory()) {
      return readEntries(path.join(directory, dirent.name), `${relative}/`);
    }
    return dirent.isFile() ? [{ path: relative, bytes: fs.readFileSync(path.join(directory, dirent.name)) }] : [];
  });
}

function toEntries(files: SkillDocument['files']): Entry[] {
  return files.map((file) => ({ path: file.path, bytes: Buffer.from(file.content, 'utf8') }));
}

/** Decodes UTF-8 text with LF endings; problems are pushed to `errors`. */
function decodeText(label: string, bytes: Buffer, errors: string[]): string {
  let text = '';
  try {
    text = UTF8.decode(bytes);
  } catch {
    errors.push(`${label} is not valid UTF-8 text`);
    return '';
  }
  if (text.includes('\0')) {
    errors.push(`${label} contains a NUL byte`);
  }
  if (text.split(/\r?\n/u).includes(SKILL_CLOSE_LINE)) {
    errors.push(`${label} contains a line "${SKILL_CLOSE_LINE}"`);
  }
  return text.replace(/\r\n/gu, '\n');
}

/** The only place the validity rules live. Throws one SkillError(400) listing every problem. */
function validate(folderName: string, folder: Folder, given?: SkillDocument): SkillDocument {
  const errors: string[] = [];
  if (given !== undefined) {
    const result = SkillDocumentSchema.safeParse(given);
    if (!result.success) {
      errors.push(...result.error.issues.map((issue) => issue.message));
    }
  }
  const files = folder.files.map((file) => {
    if (!isInsideFolder(file.path)) {
      errors.push(`File path "${file.path}" must be relative and stay inside the skill folder`);
    }
    if (file.path.toLowerCase() === SKILL_FILE_NAME.toLowerCase()) {
      errors.push(`${SKILL_FILE_NAME} cannot also be listed as a file`);
    }
    return { path: file.path, content: decodeText(file.path, file.bytes, errors) };
  });
  // Windows folds case, so paths are compared lower-cased.
  const lowered = files.map((file) => file.path.toLowerCase());
  if (new Set(lowered).size !== lowered.length) {
    errors.push('File paths must be unique, ignoring letter case');
  }
  for (const parent of lowered.filter((candidate) => lowered.some((other) => other.startsWith(`${candidate}/`)))) {
    errors.push(`File "${parent}" cannot also be a folder holding other files`);
  }
  const totalBytes = folder.files.reduce((sum, file) => sum + file.bytes.length, folder.skill?.length ?? 0);
  if (totalBytes > SKILL_MAX_BYTES) {
    errors.push(`Skill is ${totalBytes} bytes; the limit is ${SKILL_MAX_BYTES} bytes`);
  }
  let parsed: SkillDocument | null = null;
  if (folder.skill === undefined) {
    errors.push(`Missing ${SKILL_FILE_NAME}`);
  } else {
    const text = decodeText(SKILL_FILE_NAME, folder.skill, errors);
    try {
      const result = SkillDocumentSchema.safeParse({ ...parseSkillMarkdown(text), files });
      if (result.success) {
        parsed = result.data;
        if (parsed.name !== folderName) {
          errors.push(`Name "${parsed.name}" does not match folder "${folderName}"`);
        }
      } else {
        errors.push(...result.error.issues.map((issue) => issue.message));
      }
    } catch (error) {
      errors.push(toError(error).message);
    }
  }
  if (errors.length > 0 || parsed === null) {
    throw new SkillError(400, [...new Set(errors)].join('; '));
  }
  return parsed;
}

export class SkillStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  list(): SkillListResponse {
    fs.mkdirSync(this.root, { recursive: true });
    const names = fs.readdirSync(this.root, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith('.'))
      .map((dirent) => dirent.name)
      .sort();
    const skills = names.map((name) => {
      let files: SkillListResponse['skills'][number]['files'] = [];
      try {
        const folder = this.readFolder(name);
        files = folder.files.map((file) => ({ path: file.path, bytes: file.bytes.length }));
        return { name, description: validate(name, folder).description, files, error: null };
      } catch (error) {
        return { name, description: '', files, error: toError(error).message };
      }
    });
    return { root: this.root, skills };
  }

  read(name: string): SkillDocument {
    return validate(name, this.readFolder(name));
  }

  importFiles(request: SkillImportRequest): SkillDocument {
    const skillPaths = request.files.map((file) => file.path).filter((file) => file.split('/').at(-1)?.toLowerCase() === SKILL_FILE_NAME.toLowerCase());
    const [skillPath] = skillPaths;
    if (skillPaths.length !== 1 || skillPath === undefined) {
      throw new SkillError(400, `Import needs exactly one ${SKILL_FILE_NAME}`);
    }
    if (skillPath.split('/').at(-1) !== SKILL_FILE_NAME) {
      throw new SkillError(400, `The skill file must be named exactly ${SKILL_FILE_NAME}`);
    }
    const top = skillPath === SKILL_FILE_NAME ? '' : skillPath.slice(0, -SKILL_FILE_NAME.length);
    if (top.split('/').length > 2 || request.files.some((file) => !file.path.startsWith(top))) {
      throw new SkillError(400, `${SKILL_FILE_NAME} must be at the root or directly inside one folder holding every file (${top || '/'})`);
    }
    const stripped = request.files.map((file) => ({ path: file.path.slice(top.length), content: file.content }));
    const skillFile = stripped.find((file) => file.path === SKILL_FILE_NAME);
    const files = stripped.filter((file) => file.path !== SKILL_FILE_NAME);
    let name = '';
    try {
      name = parseSkillMarkdown((skillFile?.content ?? '').replace(/\r\n/gu, '\n')).name;
    } catch {
      // validate() reports the frontmatter error together with every other problem.
    }
    const doc = validate(name, { skill: Buffer.from(skillFile?.content ?? '', 'utf8'), files: toEntries(files) });
    if (fs.existsSync(this.folderPath(name)) && !request.overwrite) {
      throw new SkillError(409, `Skill /${name} already exists`);
    }
    this.writeFolder(doc);
    return doc;
  }

  update(name: string, doc: SkillDocument): SkillDocument {
    const current = this.folderPath(name);
    if (!fs.existsSync(current)) {
      throw unknownSkill(name);
    }
    const saved = validate(doc.name, { skill: Buffer.from(renderSkillMarkdown(doc), 'utf8'), files: toEntries(doc.files) }, doc);
    if (saved.name !== name && fs.existsSync(this.folderPath(saved.name))) {
      throw new SkillError(409, `Skill /${saved.name} already exists`);
    }
    this.writeFolder(saved);
    if (saved.name !== name) {
      fs.rmSync(current, { recursive: true, force: true });
    }
    return saved;
  }

  delete(name: string): void {
    const target = this.folderPath(name);
    if (!fs.existsSync(target)) {
      throw unknownSkill(name);
    }
    fs.rmSync(target, { recursive: true, force: true });
  }

  resolveForInvocation(name: string): SkillDocument {
    try {
      return this.read(name);
    } catch (error) {
      if (error instanceof SkillError && error.status === 400) {
        throw new SkillError(400, `Skill /${name} is invalid: ${error.message}`);
      }
      throw error;
    }
  }

  /** Rejects anything that is not a plain folder name, so a name can never leave the root. */
  private folderPath(name: string): string {
    if (name === '' || name !== path.basename(name) || name.includes('\\') || name.startsWith('.')) {
      throw unknownSkill(name);
    }
    return path.join(this.root, name);
  }

  private readFolder(name: string): Folder {
    const directory = this.folderPath(name);
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
      throw unknownSkill(name);
    }
    // readdir order differs across filesystems; sort so documents are deterministic.
    const entries = readEntries(directory, '').sort((a, b) => comparePaths(a.path, b.path));
    return { skill: entries.find((entry) => entry.path === SKILL_FILE_NAME)?.bytes, files: entries.filter((entry) => entry.path !== SKILL_FILE_NAME) };
  }

  /** Stages in a temp folder, moves the old one aside, renames in, and restores the old one on failure. */
  private writeFolder(doc: SkillDocument): void {
    const staging = path.join(this.root, `.tmp-${randomUUID()}`);
    const aside = path.join(this.root, `.old-${randomUUID()}`);
    const destination = this.folderPath(doc.name);
    fs.mkdirSync(staging, { recursive: true });
    try {
      fs.writeFileSync(path.join(staging, SKILL_FILE_NAME), renderSkillMarkdown(doc));
      for (const file of doc.files) {
        const target = path.join(staging, file.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content);
      }
      if (fs.existsSync(destination)) {
        fs.renameSync(destination, aside);
      }
      fs.renameSync(staging, destination);
    } catch (error) {
      try {
        if (fs.existsSync(aside) && !fs.existsSync(destination)) fs.renameSync(aside, destination);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      throw error;
    }
    fs.rmSync(aside, { recursive: true, force: true });
  }
}
