export class SkillManifestError extends Error {
  readonly filePath: string;
  /** 1-based line number, or undefined when the problem is the file as a whole. */
  readonly line: number | undefined;

  constructor(message: string, filePath: string, line?: number) {
    super(line === undefined ? `${filePath}: ${message}` : `${filePath}:${line}: ${message}`);
    this.name = 'SkillManifestError';
    this.filePath = filePath;
    this.line = line;
  }
}
