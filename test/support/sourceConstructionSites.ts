import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Finds constructor expressions under src using only Node's filesystem APIs. */
export function findConstructionSites(className: string): string[] {
  const root = 'src';
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && /\.tsx?$/u.test(entry.name)) files.push(path);
    }
  };
  visit(root);
  const expression = new RegExp(`\\bnew\\s+${className}\\s*\\(`, 'gu');
  const sites: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    while (expression.exec(source)) {
      sites.push(relative('.', file).split(sep).join('/'));
    }
  }
  return sites.sort();
}
